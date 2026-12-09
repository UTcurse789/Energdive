import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type SubscriberRow = {
    id: number;
    email: string;
    first_name: string | null;
    preferred_frequency: string | null;
    last_content_digest_sent_at: string | null;
    source: string;
};

type ListmonkMockRecord = {
    id: number;
    email: string;
    name?: string;
    status: string;
    lists: Array<number | { id: number; subscription_status?: string }>;
    attribs?: Record<string, unknown>;
};

function loadBriefingSubscribers(options: {
    localUsers?: SubscriberRow[];
    localBlocked?: string[];
    listmonkSubscribers?: ListmonkMockRecord[];
    perPage?: number;
}) {
    const requestedUrls: string[] = [];
    const listmonkSubscribers = options.listmonkSubscribers || [];
    const perPage = options.perPage || 100;

    const json = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

    const mockFetch = async (input: string | URL | Request) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        requestedUrls.push(url.toString());
        assert.ok(!url.hostname.includes("brevo"), `Brevo must never be called: ${url}`);

        if (url.pathname === "/api/subscribers") {
            const sqlQuery = url.searchParams.get("query");
            if (sqlQuery) {
                const match = /subscribers\.email = '([^']*)'/.exec(sqlQuery);
                const email = match ? match[1].replace(/''/g, "'") : "";
                const found = listmonkSubscribers.filter((s) => s.email.toLowerCase() === email);
                return json({ data: { results: found, total: found.length } });
            }
            const listIds = url.searchParams.getAll("list_id").map(Number);
            const page = Number(url.searchParams.get("page") || "1");
            const pageLimit = Math.min(Number(url.searchParams.get("per_page") || perPage), perPage);
            const matched = listIds.length > 0
                ? listmonkSubscribers.filter((sub) => {
                    const subLists = sub.lists.map((entry) => (typeof entry === "number" ? entry : entry.id));
                    return listIds.some((id) => subLists.includes(id));
                })
                : listmonkSubscribers;
            const start = (page - 1) * pageLimit;
            return json({
                data: {
                    results: matched.slice(start, start + pageLimit),
                    total: matched.length,
                },
            });
        }

        throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const query = async (sql: string, params: unknown[] = []) => {
        const compact = sql.replace(/\s+/g, " ").trim();
        if (compact.includes("AS combined")) {
            const email = params[0] as string | null;
            const rows = (options.localUsers || []).filter((r) => !email || r.email === email);
            return { rows };
        }
        if (compact.includes("AS suppressed")) {
            const email = params[0] as string | null;
            const rows = (options.localBlocked || [])
                .filter((e) => !email || e === email)
                .map((e) => ({ email: e }));
            return { rows };
        }
        if (compact.startsWith("SELECT LOWER(email) AS email, MAX(sent_at)")) {
            return { rows: [] };
        }
        throw new Error(`Unexpected SQL: ${compact}`);
    };

    const mocks: Record<string, unknown> = {
        "./db": { query },
        "node:crypto": crypto,
    };

    const cache = new Map<string, { exports: Record<string, unknown> }>();
    const context = vm.createContext({
        URL,
        URLSearchParams,
        fetch: mockFetch,
        AbortController,
        Buffer,
        setTimeout,
        clearTimeout,
        process: {
            env: {
                LISTMONK_BASE_URL: "https://listmonk.example.test",
                LISTMONK_API_USERNAME: "test-user",
                LISTMONK_API_TOKEN: "test-token",
            },
        },
        console: { log: () => {}, warn: () => {}, error: () => {} },
    });

    function load(relPath: string): Record<string, unknown> {
        if (relPath in mocks) return mocks[relPath] as Record<string, unknown>;
        if (cache.has(relPath)) return cache.get(relPath)!.exports;
        const full = path.join(process.cwd(), "lib", `${relPath.replace(/^\.\//, "")}.ts`);
        const compiled = ts.transpileModule(readFileSync(full, "utf8"), {
            compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
        }).outputText;
        const mod = { exports: {} as Record<string, unknown> };
        cache.set(relPath, mod);
        const req = (specifier: string) => {
            if (specifier in mocks) return mocks[specifier];
            return load(specifier);
        };
        vm.runInContext(`(function(require, module, exports) {${compiled}\n})`, context)(req, mod, mod.exports);
        return mod.exports;
    }

    const mod = load("./briefing-subscribers");
    return {
        discoverBriefingSubscribers: mod.discoverBriefingSubscribers as (email?: string) => Promise<SubscriberRow[]>,
        currentBriefingSubscriber: mod.currentBriefingSubscriber as (email: string) => Promise<SubscriberRow | null>,
        requestedUrls,
    };
}

test("Listmonk subscriber discovery supports List 3 and 4, suppresses List 5, and excludes List 6/7 without verified consent", async () => {
    const harness = loadBriefingSubscribers({
        localUsers: [
            {
                id: 101,
                email: "local-blocked-on-list5@example.test",
                first_name: "Blocked",
                preferred_frequency: "daily",
                last_content_digest_sent_at: null,
                source: "user",
            },
        ],
        localBlocked: ["local-opted-out@example.test"],
        listmonkSubscribers: [
            {
                id: 1,
                email: "newsletter@example.test",
                name: "Neha Sharma",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "Daily x1" },
            },
            {
                id: 2,
                email: "registered@example.test",
                name: "Ravi Kumar",
                status: "enabled",
                lists: [{ id: 4, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "Weekly x1" },
            },
            {
                id: 3,
                email: "list3-and-list6@example.test",
                name: "Priya",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "confirmed" }, { id: 6, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily", marketing_eligible: true },
            },
            {
                id: 4,
                email: "partial-list6-only@example.test",
                name: "Partial Only",
                status: "enabled",
                lists: [{ id: 6, subscription_status: "confirmed" }],
                attribs: { subscriber_kind: "partial", preferred_frequency: "daily", marketing_eligible: false },
            },
            {
                id: 5,
                email: "holding-list7-only@example.test",
                name: "Holding Only",
                status: "enabled",
                lists: [{ id: 7, subscription_status: "confirmed" }],
                attribs: { subscriber_kind: "unclassified", preferred_frequency: "daily", marketing_eligible: false },
            },
            {
                id: 6,
                email: "list5-suppressed@example.test",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "confirmed" }, { id: 5, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily" },
            },
            {
                id: 7,
                email: "local-blocked-on-list5@example.test",
                status: "blocklisted",
                lists: [{ id: 5, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily" },
            },
            {
                id: 8,
                email: "local-opted-out@example.test",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily" },
            },
        ],
    });

    const discovered = await harness.discoverBriefingSubscribers();
    const emails = Array.from(discovered, (s) => s.email).sort();

    assert.deepEqual(emails, [
        "list3-and-list6@example.test",
        "newsletter@example.test",
        "registered@example.test",
    ]);
    assert.equal(discovered.find((s) => s.email === "newsletter@example.test")?.source, "listmonk");
    assert.equal(discovered.find((s) => s.email === "newsletter@example.test")?.first_name, "Neha");
    assert.equal(discovered.find((s) => s.email === "registered@example.test")?.preferred_frequency, "weekly");

    // Verify no query ever targets List 6 or List 7
    assert.ok(harness.requestedUrls.every((u) => !u.includes("list_id=6") && !u.includes("list_id=7")));
});

test("currentBriefingSubscriber performs fresh Listmonk + local checks and blocks List 5, blocklisted, and List 6-only contacts", async () => {
    const harness = loadBriefingSubscribers({
        localBlocked: ["local-optout@example.test"],
        listmonkSubscribers: [
            {
                id: 10,
                email: "active@example.test",
                name: "Anita Verma",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "Weekly x1" },
            },
            {
                id: 11,
                email: "list5@example.test",
                status: "enabled",
                lists: [{ id: 4, subscription_status: "confirmed" }, { id: 5, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily" },
            },
            {
                id: 12,
                email: "blocklisted@example.test",
                status: "blocklisted",
                lists: [{ id: 3, subscription_status: "confirmed" }],
                attribs: { preferred_frequency: "daily" },
            },
            {
                id: 13,
                email: "partial-only@example.test",
                status: "enabled",
                lists: [{ id: 6, subscription_status: "confirmed" }],
                attribs: { subscriber_kind: "partial", preferred_frequency: "daily" },
            },
            {
                id: 14,
                email: "unsubscribed-list3@example.test",
                status: "enabled",
                lists: [{ id: 3, subscription_status: "unsubscribed" }],
                attribs: { preferred_frequency: "daily" },
            },
        ],
    });

    const active = await harness.currentBriefingSubscriber("Active@Example.Test");
    assert.equal(active?.email, "active@example.test");
    assert.equal(active?.first_name, "Anita");
    assert.equal(active?.preferred_frequency, "weekly");

    assert.equal(await harness.currentBriefingSubscriber("local-optout@example.test"), null);
    assert.equal(await harness.currentBriefingSubscriber("list5@example.test"), null);
    assert.equal(await harness.currentBriefingSubscriber("blocklisted@example.test"), null);
    assert.equal(await harness.currentBriefingSubscriber("partial-only@example.test"), null);
    assert.equal(await harness.currentBriefingSubscriber("unsubscribed-list3@example.test"), null);
});
