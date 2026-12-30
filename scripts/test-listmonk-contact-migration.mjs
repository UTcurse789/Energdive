
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

function harness({profile,suppressed=false,duplicate=false}={}) {
    const calls=[];
    const source=ts.transpileModule(readFileSync("lib/brevoSync.ts","utf8"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText;
    const exports={};
    const mocks={
        "@/lib/db":{query:async(sql,params)=>{
            assert.equal(params[0],"member@example.test");
            if(sql.includes("SELECT EXISTS")) return {rows:[{suppressed}]};
            return {rows:duplicate?[profile,profile]:profile?[profile]:[]};
        }},
        "@/lib/getFullUserProfile":{getFullUserProfile:async()=>profile},
        "@/lib/listmonk":{
            isRegisteredListmonkEligible:p=>p.onboarding_completed===true&&p.verification_status==="verified"&&p.preferred_formats?.length&&p.content_digest_opted_out!==true,
            syncRegisteredUserToListmonk:async p=>{calls.push({kind:"registered",profile:p});return "created";},
            trackRegistrationContactInListmonk:async(p,kind)=>{calls.push({kind,profile:p});return "created";}
        }
    };
    vm.runInNewContext(source,{exports,require:name=>{assert.ok(name in mocks,"No Brevo or other network client import");return mocks[name];}},{filename:"lib/brevoSync.ts"});
    return {exports,calls};
}
const entry={email:"member@example.test",name:"Member"};
test("legacy verified contact sync promotes only authoritative eligible members",async()=>{
    const profile={email:entry.email,clerk_id:"user_1",onboarding_completed:true,verification_status:"verified",preferred_formats:["News Briefing"],preferred_frequency:"daily"};
    const h=harness({profile});
    assert.equal(await h.exports.syncVerifiedUserToBrevo(entry),"created");
    assert.deepEqual(h.calls.map(c=>c.kind),["registered"]);
});
test("incomplete or no-marketing-consent registrations are not marketing subscribers",async()=>{
    for(const [profile,destination] of [[{email:entry.email,onboarding_completed:false,verification_status:"verified"},"partial"],[{email:entry.email,onboarding_completed:true,verification_status:"verified",preferred_formats:[]},"holding"]]){
        const h=harness({profile});await h.exports.syncVerifiedUserToBrevo(entry);
        assert.deepEqual(h.calls.map(c=>c.kind),[destination]);
    }
});
test("partial webhook can never promote a fully registered account",async()=>{
    const h=harness({profile:{email:entry.email,onboarding_completed:true,verification_status:"verified",preferred_formats:["News Briefing"]}});
    await h.exports.syncPartialContactToBrevo(entry);
    assert.deepEqual(h.calls.map(c=>c.kind),["partial"]);
});
test("local opt-out and duplicate identity refuse provider mutations",async()=>{
    const a=harness({suppressed:true});
    assert.equal(await a.exports.syncVerifiedUserToBrevo(entry),"skipped_blocklisted");
    assert.equal(await a.exports.syncPartialContactToBrevo(entry),"skipped_blocklisted");
    assert.equal(a.calls.length,0);
    const d=harness({duplicate:true,profile:{email:entry.email}});
    await assert.rejects(d.exports.syncVerifiedUserToBrevo(entry),/reconciliation/);
    assert.equal(d.calls.length,0);
});
