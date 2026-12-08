import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

function loadSubscribeRoute(options: {
    existingLetterbox?: Array<{ id: number; content_digest_opted_out?: boolean }>;
    existingOptedOutUser?: boolean;
    listmonkResult?: string;
}) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const listmonkSyncCalls: unknown[] = [];
    const thankYouCalls: string[] = [];
    const posthogCalls: unknown[] = [];

    const source = readFileSync(path.join(process.cwd(), "app/api/subscribe/route.ts"), "utf8");
    const compiled = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    }).outputText;

    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "next/server": {
            NextRequest: Request,
            NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
        },
        "@/lib/db": {
            query: async (sql: string, params: unknown[] = []) => {
                queries.push({ sql, params });
                if (sql.includes("FROM subscribe_letterbox")) {
                    return { rows: options.existingLetterbox || [] };
                }
                if (sql.includes("FROM users")) {
                    return { rows: options.existingOptedOutUser ? [{ content_digest_opted_out: true }] : [] };
                }
                return { rows: [] };
            },
        },
        "@/lib/email": {
            sendNewsletterSubscriptionThanksEmail: async (email: string) => {
                thankYouCalls.push(email);
            },
        },
        "@/lib/posthog-server": {
            getPostHogClient: () => ({ capture: (event: unknown) => posthogCalls.push(event) }),
        },
        "@/lib/listmonk": {
            syncNewsletterSubscriberToListmonk: async (input: unknown) => {
                listmonkSyncCalls.push(input);
                return options.listmonkResult || "created";
            },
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
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        fetch: async () => new Response("{}", { status: 404 }),
        process: { env: { NODE_ENV: "production" } },
        console: { log: () => {}, warn: () => {}, error: () => {} },
    }, { filename: "app/api/subscribe/route.ts" })(
        (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        },
        moduleObject,
        moduleObject.exports
    );

    return {
        post: moduleObject.exports.POST as (req: Request) => Promise<Response>,
        queries,
        listmonkSyncCalls,
        thankYouCalls,
        posthogCalls,
    };
}

function loadUnsubscribeRoute(options: { blocklistThrows?: boolean } = {}) {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const blocklistedEmails: string[] = [];

    const source = readFileSync(path.join(process.cwd(), "app/api/unsubscribe/route.ts"), "utf8");
    const compiled = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    }).outputText;

    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "next/server": {
            NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
        },
        "@/lib/db": {
            query: async (sql: string, params: unknown[] = []) => {
                queries.push({ sql, params });
                return { rows: [] };
            },
        },
        "@/lib/listmonk": {
            blocklistListmonkSubscriber: async (email: string) => {
                blocklistedEmails.push(email);
                if (options.blocklistThrows) throw new Error("Listmonk down");
                return "blocklisted";
            },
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
    }, { filename: "app/api/unsubscribe/route.ts" })(
        (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        },
        moduleObject,
        moduleObject.exports
    );

    return {
        post: moduleObject.exports.POST as (req: Request) => Promise<Response>,
        queries,
        blocklistedEmails,
    };
}

test("/api/subscribe syncs new subscribers to Listmonk, sends Listmonk thanks email, and preserves API contract", async () => {
    const route = loadSubscribeRoute({});
    const req = new Request("http://localhost/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
            email: "Reader@Example.Test",
            frequency: "Daily x1",
            preferences: ["News Briefing"],
            source: "Newsletter Page",
        }),
    });
    const res = await route.post(req);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        success: true,
        message: "You're subscribed successfully. Please check your inbox.",
    });
    assert.equal(route.listmonkSyncCalls.length, 1);
    assert.deepEqual(route.thankYouCalls, ["reader@example.test"]);
});

test("/api/subscribe rejects duplicate subscriptions, locally opted-out users, and Listmonk blocklisted contacts", async () => {
    const duplicate = loadSubscribeRoute({ existingLetterbox: [{ id: 1, content_digest_opted_out: false }] });
    const dupRes = await duplicate.post(new Request("http://localhost/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "reader@example.test" }),
    }));
    assert.equal(dupRes.status, 400);
    assert.deepEqual(await dupRes.json(), { error: "You are already subscribed." });
    assert.equal(duplicate.listmonkSyncCalls.length, 0);

    const optedOutUser = loadSubscribeRoute({ existingOptedOutUser: true });
    const optOutRes = await optedOutUser.post(new Request("http://localhost/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "optedout@example.test" }),
    }));
    assert.equal(optOutRes.status, 400);
    assert.equal(optedOutUser.listmonkSyncCalls.length, 0);
    assert.equal(optedOutUser.thankYouCalls.length, 0);

    const blocklisted = loadSubscribeRoute({ listmonkResult: "skipped_blocklisted" });
    const blockRes = await blocklisted.post(new Request("http://localhost/api/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "blocked@example.test" }),
    }));
    assert.equal(blockRes.status, 400);
    assert.equal(blocklisted.thankYouCalls.length, 0);
    assert.ok(blocklisted.queries.some((q) => q.sql.includes("UPDATE subscribe_letterbox SET content_digest_opted_out = true")));
});

test("/api/unsubscribe persists local suppression and blocklists in Listmonk without Brevo", async () => {
    const route = loadUnsubscribeRoute();
    const res = await route.post(new Request("http://localhost/api/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "Reader@Example.Test", reason: "Too many emails" }),
    }));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
        success: true,
        message: "You have been successfully unsubscribed.",
    });
    assert.equal(route.blocklistedEmails.length, 1);
    assert.equal(route.blocklistedEmails[0], "reader@example.test");
    assert.ok(route.queries.some((q) => q.sql.includes("UPDATE users SET content_digest_opted_out = true")));
    assert.ok(route.queries.some((q) => q.sql.includes("UPDATE subscribe_letterbox SET content_digest_opted_out = true")));

    // Outage resilience: local suppression still returns 200 if Listmonk fails
    const outageRoute = loadUnsubscribeRoute({ blocklistThrows: true });
    const outageRes = await outageRoute.post(new Request("http://localhost/api/unsubscribe", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "reader@example.test", reason: "Not interested" }),
    }));
    assert.equal(outageRes.status, 200);
});
