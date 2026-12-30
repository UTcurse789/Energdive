import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { createHash } from "node:crypto";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server.js";

function load(file, mocks = {}, extra = {}) {
    const code = ts.transpileModule(readFileSync(file, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
    }).outputText;
    const exports = {};
    vm.runInNewContext(code, {
        exports, process: { env: {} }, console: {log(){},warn(){},error(){}}, Response, Request,
        require: name => {
            if (!(name in mocks)) throw new Error("Unexpected import: " + name);
            return mocks[name];
        }, ...extra
    }, { filename: file });
    return exports;
}

test("SES email OTP survives separate module instances; isolated and one-time", async () => {
    const db = new PGlite();
    try {
        await db.exec("CREATE TABLE otp_codes(id SERIAL PRIMARY KEY, email VARCHAR(255) NOT NULL, otp VARCHAR(10) NOT NULL, expires_at TIMESTAMPTZ NOT NULL, attempts INT DEFAULT 0 NOT NULL, used BOOLEAN DEFAULT false NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())");
        const codes = [1234, 2345, 3456, 4567, 5678, 6789, 7890, 8901, 9012, 1010, 2020];
        const mocks = {"node:crypto": { createHash, randomInt: () => codes.shift() }, "@/lib/db": { getClient: async () => ({query: (s,p) => db.query(s,p),release(){}}) }};
        const sender = load("lib/scoped-email-otp.ts",mocks);
        const verifier = load("lib/scoped-email-otp.ts",mocks);
        const a = await sender.issueEmailOtp("magic-login","a@example.test");
        const b = await sender.issueEmailOtp("magic-login","b@example.test");
        assert.equal(await verifier.consumeEmailOtp("magic-login","b@example.test",a),false);
        assert.equal(await verifier.consumeEmailOtp("onboarding:user_a","a@example.test",a),false);
        assert.equal(await verifier.consumeEmailOtp("magic-login","a@example.test",a),true);
        assert.equal(await verifier.consumeEmailOtp("magic-login","a@example.test",a),false);
        assert.equal(await verifier.consumeEmailOtp("magic-login","b@example.test",b),true);
        const oldA=await sender.issueEmailOtp("onboarding:user_a","a@example.test");
        const newA=await sender.issueEmailOtp("onboarding:user_a","a@example.test");
        assert.equal(await verifier.consumeEmailOtp("onboarding:user_a","a@example.test",oldA),false);
        assert.equal(await verifier.consumeEmailOtp("onboarding:user_b","a@example.test",newA),false);
        assert.equal(await verifier.consumeEmailOtp("onboarding:user_a","a@example.test",newA),true);
        const locked=await sender.issueEmailOtp("magic-login","locked@example.test");
        for(let i=0;i<5;i++) assert.equal(await verifier.consumeEmailOtp("magic-login","locked@example.test","0000"),false);
        assert.equal(await verifier.consumeEmailOtp("magic-login","locked@example.test",locked),false);
        const expired=await sender.issueEmailOtp("magic-login","expired@example.test");
        await db.exec("UPDATE otp_codes SET expires_at=NOW()-INTERVAL '1 second' WHERE used=false");
        assert.equal(await verifier.consumeEmailOtp("magic-login","expired@example.test",expired),false);
        for(let i=0;i<5;i++) await sender.issueEmailOtp("magic-login","limited@example.test");
        await assert.rejects(sender.issueEmailOtp("magic-login","limited@example.test"), /Too many OTP requests/);
    } finally { await db.close(); }
});

test("magic login rejects mismatched DB identity, rejects mismatched Clerk identity, signs correct account", async () => {
    const tickets=[]; const updates=[]; const consumed=[];
    const rows={1:{id:1,clerk_id:"user_a",email:"a@example.test"},2:{id:2,clerk_id:"user_b",email:"b@example.test"},3:{id:3,clerk_id:"user_b",email:"a@example.test"}};
    const route=load("app/api/auth/magic-otp-verify/route.ts",{
        "next/server": {NextResponse:{json:(body,init)=>Response.json(body,init)}},
        "@/lib/scoped-email-otp": {consumeEmailOtp:async(p,e,c)=>{consumed.push([p,e,c]);return true;}},
        "@clerk/nextjs/server": {clerkClient:async()=>({users:{getUser:async id=>({emailAddresses:[{emailAddress:id==="user_a"?"a@example.test":"b@example.test"}]})},signInTokens:{createSignInToken:async input=>{tickets.push(input.userId);return {token:"test-only"};}}})},
        "@/lib/queries/users":{getUserByInternalId:async id=>rows[id],writePendingCommunities:async()=>{}},
        "@/lib/brevoSync":{}, "@/lib/getFullUserProfile":{getFullUserProfile:async()=>null}, "@/lib/zoho-leads":{},
        "@/lib/db":{query:async(s,p)=>{updates.push(p);return {rows:[]};}}, "@/lib/system-logger":{logEvent:async()=>{}}
    });
    const request=(userId,email)=>new Request("http://localhost/api/auth/magic-otp-verify",{method:"POST",body:JSON.stringify({userId,email,otp:"1234"})});
    assert.equal((await route.POST(request(2,"a@example.test"))).status,400);
    assert.equal(consumed.length,0); assert.equal(tickets.length,0); assert.equal(updates.length,0);
    assert.equal((await route.POST(request(3,"a@example.test"))).status,409);
    assert.equal(tickets.length,0); assert.equal(updates.length,0);
    assert.equal((await route.POST(request(1,"a@example.test"))).status,200);
    assert.deepEqual(tickets,["user_a"]);
});

test("legacy email-only ticket endpoint no longer creates a session",async()=>{
    const route=load("app/api/auth/email-verify/route.ts",{"next/server":{NextResponse:{json:(b,i)=>Response.json(b,i)}},"@/lib/api/no-cache":{NO_CACHE_HEADERS:{"Cache-Control":"private, no-store"}}});
    const res=await route.POST(new Request("http://localhost/api/auth/email-verify",{method:"POST",body:JSON.stringify({email:"b@example.test"})}));
    assert.equal(res.status,410); assert.match(res.headers.get("cache-control"),/no-store/);
    assert.equal("token" in await res.json(),false);
});

test("private route cache rules do not allow shared cached HTML or auth APIs",async()=>{
    const config=load("next.config.ts").default;
    for (const path of ["/dashboard","/dashboard/settings","/energclub/dashboard","/onboarding","/auth","/auth/sso-callback","/verify-access","/membership-access","/api/user/profile","/api/auth/magic-otp-verify"]) {
        const response=await unstable_getResponseFromNextConfig({url:"https://www.energdive.com"+path,nextConfig:config});
        assert.match(response.headers.get("cache-control")||"",/no-store/,path);
        assert.doesNotMatch(response.headers.get("cache-control")||"",/public|s-maxage/,path);
        assert.equal(response.headers.get("cloudflare-cdn-cache-control"),"no-store",path);
    }
    const publicResponse=await unstable_getResponseFromNextConfig({url:"https://www.energdive.com/news/example",nextConfig:config});
    assert.doesNotMatch(publicResponse.headers.get("cache-control")||"",/s-maxage/);
});

test("saved articles do not resolve a different Clerk ID by email",async()=>{
    const calls=[];
    const loadSaved=load("lib/queries/saved-articles.ts",{"@/lib/db":{query:async (sql,params)=>{calls.push([sql,params]);return {rows:sql.includes("LOWER(email)")?[{id:20,clerk_id:"user_b"}]:[]};}}});
    await assert.rejects(loadSaved.listSavedArticles({clerkId:"user_a",email:"b@example.test"}),/identity reconciliation/);
    assert.equal(calls.some(([sql])=>sql.includes("FROM saved_articles")),false);
});

test("dashboard refuses to render the previous authenticated account",()=>{
    const jsx=(type,props)=>({type,props});
    const react={createContext:()=>({Provider:"provider"}),useContext:()=>null,useState:x=>[x,()=>{}],useCallback:f=>f,useEffect:()=>{}};
    const mocks={"react":react,"react/jsx-runtime":{jsx,jsxs:jsx},"@clerk/nextjs":{useAuth:()=>({isLoaded:true,userId:"user_b"})},"next/navigation":{useRouter:()=>({refresh(){}})},"./dashboard-header":{},"./edit-profile-modal":{},"./dashboard-sidebar":{}};
    const shell=load("components/dashboard/dashboard-shell.tsx",mocks).default;
    const tree=shell({initialProfile:{clerk_id:"user_a"},children:"PRIVATE A"});
    assert.equal(tree.props.role,"status");
    assert.doesNotMatch(JSON.stringify(tree),/PRIVATE A/);
});

test("profile API responds only with the current Clerk account and prevents shared caching",async()=>{
    let identity="user_a";
    const reads=[];
    const route=load("app/api/user/profile/route.ts",{
        "next/server":{NextResponse:{json:(b,i)=>Response.json(b,i)}},
        "@clerk/nextjs/server":{auth:async()=>({userId:identity}),currentUser:async()=>({id:identity,primaryEmailAddress:{emailAddress:identity+"@example.test"},publicMetadata:{}})},
        "@/lib/queries":{ensureUserProfileRow:async()=>{},getUserProfile:async(id)=>{reads.push(id);return {clerk_id:id,email:id+"@example.test"};},hasUserDownloads:async()=>false}
    });
    const a=await route.GET(); identity="user_b"; const b=await route.GET(); identity=null; const anonymous=await route.GET();
    assert.equal((await a.json()).user.clerk_id,"user_a");
    assert.equal((await b.json()).user.clerk_id,"user_b");
    assert.equal(anonymous.status,401);
    assert.deepEqual(reads,["user_a","user_b"]);
    for (const response of [a,b,anonymous]) assert.match(response.headers.get("cache-control"),/private.*|no-store/);
});
