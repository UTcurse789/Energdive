import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type Profile = Record<string, unknown>;

function loadRoute(options: { profile: Profile; registeredResult: string }) {
    const registeredProfiles: Profile[] = [];
    const newsletterProfiles: Profile[] = [];
    let updates = 0;
    const source = readFileSync(path.join(process.cwd(), "app/api/user/update-profile/route.ts"), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "@clerk/nextjs/server": { auth: async () => ({ userId: "user_test" }), clerkClient: async () => ({ users: { updateUser: async () => {} } }) },
        "next/server": { NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } },
        "@/lib/queries/users": { updateUserProfile: async () => { updates += 1; } },
        "@/lib/brevoSync": { __esModule: true, default: async () => {} },
        "@/lib/getFullUserProfile": { getFullUserProfile: async () => options.profile },
        "@/lib/listmonk": {
            syncRegisteredUserToListmonk: async (profile: Profile) => { registeredProfiles.push(profile); return options.registeredResult; },
            refreshNewsletterOnlyProfileInListmonk: async (profile: Profile) => { newsletterProfiles.push(profile); return "updated"; },
        },
    };
    vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, {
        require: (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        },
        module: moduleObject,
        exports: moduleObject.exports,
        Response,
        console: { log: () => {}, warn: () => {}, error: () => {} },
    }, { filename: "app/api/user/update-profile/route.ts" })(
        (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        }, moduleObject, moduleObject.exports
    );
    return { post: moduleObject.exports.POST as (request: Request) => Promise<Response>, registeredProfiles, newsletterProfiles, updates: () => updates };
}

function request() {
    return new Request("http://localhost/api/user/update-profile", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferredFrequency: "Weekly x1", preferredFormats: ["News Briefing"] }),
    });
}

test("newsletter-only profile updates refresh only the newsletter Listmonk path", async () => {
    const profile = { email: "newsletter@example.test", onboarding_completed: false, verification_status: "verified", preferred_frequency: "Weekly x1", preferred_formats: ["News Briefing"] };
    const route = loadRoute({ profile, registeredResult: "skipped_ineligible" });
    const response = await route.post(request());
    assert.equal(response.status, 200);
    assert.equal(route.updates(), 1);
    assert.deepEqual(route.registeredProfiles, [profile]);
    assert.deepEqual(route.newsletterProfiles, [profile]);
});

test("registered profile updates retain the registered sync and do not invoke newsletter refresh", async () => {
    const profile = { email: "member@example.test", onboarding_completed: true, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["Insights"] };
    const route = loadRoute({ profile, registeredResult: "updated" });
    const response = await route.post(request());
    assert.equal(response.status, 200);
    assert.deepEqual(route.registeredProfiles, [profile]);
    assert.deepEqual(route.newsletterProfiles, []);
});
