import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type Profile = Record<string, unknown>;

function loadRoute(options: { validOtp: boolean; profile: Profile | null }) {
    const afterCallbacks: Array<() => Promise<void> | void> = [];
    const listmonkProfiles: Profile[] = [];
    const errors: unknown[][] = [];
    const transactionStatements: string[] = [];
    const pending = { id: 17, email: "member@example.test", name: "Member Test", phone: null, company: null, source: "website", crm_lead_id: null, verification_status: "pending", communities: [], sub_communities: [] };
    const query = async (sql: string) => {
        if (sql.includes("FROM pending_verifications")) return { rows: [pending] };
        if (sql.includes("FROM users u")) return { rows: options.profile ? [options.profile] : [] };
        return { rows: [] };
    };
    const getClient = async () => ({
        query: async (sql: string) => {
            transactionStatements.push(sql);
            if (sql.includes("SELECT id, membership_id")) return { rows: [{ id: 42, membership_id: "ENCL-TEST-42" }] };
            if (sql.includes("SELECT membership_id FROM users")) return { rows: [{ membership_id: "ENCL-TEST-42" }] };
            if (sql.includes("RETURNING membership_id")) return { rows: [{ membership_id: "ENCL-TEST-42" }] };
            return { rows: [] };
        },
        release: () => {},
    });
    const source = readFileSync(path.join(process.cwd(), "app/api/auth/verify-otp/route.ts"), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "next/server": { after: (callback: () => Promise<void> | void) => afterCallbacks.push(callback), NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } },
        "@/lib/otp": { verifyOtp: () => options.validOtp },
        "@/lib/magic-link-db": { markTokenUsed: async () => {} },
        "@/lib/db": { query, getClient },
        "@/lib/zoho-leads": { createZohoDuplicateLead: async () => undefined },
        "@/lib/brevoSync": { syncVerifiedUserToBrevo: async () => {}, getBrevoContact: async () => null },
        "@/lib/email": { sendMembershipWelcomeCardEmail: async () => {} },
        "@/lib/system-logger": { logEvent: async () => {} },
        "@/lib/consent-logger": { logConsent: async () => {}, extractIpAddress: () => "127.0.0.1" },
        "@/lib/data-provenance": { resolveDataSource: () => "website" },
        "@/lib/queries": { issueMagicToken: async () => ({ token: "mock-token" }) },
        "@/lib/listmonk": { syncRegisteredUserToListmonk: async (profile: Profile) => { listmonkProfiles.push(profile); return "updated"; } },
    };
    vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, {
        require: (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        },
        module: moduleObject,
        exports: moduleObject.exports,
        Math,
        Response,
        console: { log: () => {}, warn: () => {}, error: (...args: unknown[]) => errors.push(args.map((argument) => argument && typeof argument === "object" && "message" in argument ? { message: (argument as { message: unknown }).message } : argument)) },
    }, { filename: "app/api/auth/verify-otp/route.ts" })(
        (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        }, moduleObject, moduleObject.exports
    );
    return {
        post: moduleObject.exports.POST as (request: Request) => Promise<Response>,
        listmonkProfiles,
        transactionStatements,
        runAfter: async () => { for (const callback of afterCallbacks) await callback(); },
        scheduledAfterCount: () => afterCallbacks.length,
        errors,
    };
}

function request() {
    return new Request("http://localhost/api/auth/verify-otp", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "member@example.test", otp: "123456" }),
    });
}

test("verified, onboarding-complete OTP registration schedules List 4 sync only after commit", async () => {
    const profile = { email: "member@example.test", onboarding_completed: true, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["News Briefing"] };
    const route = loadRoute({ validOtp: true, profile });
    const response = await route.post(request());
    assert.equal(response.status, 200, JSON.stringify(route.errors));
    assert.ok(route.transactionStatements.some((statement) => statement.includes("COMMIT")));
    assert.equal(route.listmonkProfiles.length, 0, "after() has not run while processing the response");
    assert.equal(route.scheduledAfterCount(), 1);
    await route.runAfter();
    assert.deepEqual(route.listmonkProfiles, [profile]);
});

test("invalid OTP never schedules a Listmonk member sync", async () => {
    const route = loadRoute({ validOtp: false, profile: null });
    const response = await route.post(request());
    assert.equal(response.status, 400);
    assert.equal(route.scheduledAfterCount(), 0);
    assert.deepEqual(route.listmonkProfiles, []);
});

test("an incomplete onboarding snapshot never schedules a List 4 sync", async () => {
    const profile = { email: "member@example.test", onboarding_completed: false, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["News Briefing"] };
    const route = loadRoute({ validOtp: true, profile });
    const response = await route.post(request());
    assert.equal(response.status, 200, JSON.stringify(route.errors));
    assert.equal(route.scheduledAfterCount(), 0);
    assert.deepEqual(route.listmonkProfiles, []);
});

test("an unverified snapshot never schedules a List 4 sync", async () => {
    const profile = { email: "member@example.test", onboarding_completed: true, verification_status: "pending", preferred_frequency: "daily", preferred_formats: ["News Briefing"] };
    const route = loadRoute({ validOtp: true, profile });
    const response = await route.post(request());
    assert.equal(response.status, 200, JSON.stringify(route.errors));
    assert.equal(route.scheduledAfterCount(), 0);
    assert.deepEqual(route.listmonkProfiles, []);
});
