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
    const blocklistedEmails: string[] = [];
    let updates = 0;
    const source = readFileSync(path.join(process.cwd(), "app/api/user/update-profile/route.ts"), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "@clerk/nextjs/server": { auth: async () => ({ userId: "user_test" }), clerkClient: async () => ({ users: { updateUser: async () => {} } }) },
        "next/server": { NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } },
        "@/lib/queries/users": { updateUserProfile: async () => { updates += 1; } },
        "@/lib/getFullUserProfile": { getFullUserProfile: async () => options.profile },
        "@/lib/listmonk": {
            syncRegisteredUserToListmonk: async (profile: Profile) => { registeredProfiles.push(profile); return options.registeredResult; },
            refreshNewsletterOnlyProfileInListmonk: async (profile: Profile) => { newsletterProfiles.push(profile); return "updated"; },
            blocklistListmonkSubscriber: async (email: string) => { blocklistedEmails.push(email); return "blocklisted"; },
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
    return {
        post: moduleObject.exports.POST as (request: Request) => Promise<Response>,
        registeredProfiles,
        newsletterProfiles,
        blocklistedEmails,
        updates: () => updates,
    };
}

function request(body: Record<string, unknown> = { preferredFrequency: "Weekly x1", preferredFormats: ["News Briefing"] }) {
    return new Request("http://localhost/api/user/update-profile", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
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
    assert.deepEqual(route.blocklistedEmails, []);
});

test("registered profile updates retain the registered sync and do not invoke newsletter refresh", async () => {
    const profile = { email: "member@example.test", onboarding_completed: true, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["Insights"] };
    const route = loadRoute({ profile, registeredResult: "updated" });
    const response = await route.post(request());
    assert.equal(response.status, 200);
    assert.deepEqual(route.registeredProfiles, [profile]);
    assert.deepEqual(route.newsletterProfiles, []);
    assert.deepEqual(route.blocklistedEmails, []);
});

test("opting out in profile settings blocklists the subscriber in Listmonk", async () => {
    const profile = {
        email: "opted-out@example.test",
        onboarding_completed: true,
        verification_status: "verified",
        content_digest_opted_out: true,
        preferred_frequency: "daily",
        preferred_formats: ["News Briefing"],
    };
    const route = loadRoute({ profile, registeredResult: "skipped_ineligible" });
    const response = await route.post(request({ contentDigestOptedOut: true }));
    assert.equal(response.status, 200);
    assert.deepEqual(route.blocklistedEmails, ["opted-out@example.test"]);
    assert.deepEqual(route.newsletterProfiles, []);
});
