import assert from "node:assert/strict";
import test from "node:test";
import {
    blocklistListmonkSubscriber,
    getListmonkConfig,
    isRegisteredListmonkEligible,
    ListmonkApiError,
    ListmonkClient,
    ListmonkConfigurationError,
    buildListmonkEmailQuery,
    normalizeListmonkEmail,
    normalizeListmonkFrequency,
    refreshNewsletterOnlyProfileInListmonk,
    syncPartialSubscriberToListmonk,
    trackRegistrationContactInListmonk,
    syncNewsletterSubscriberToListmonk,
    syncRegisteredUserToListmonk,
    type ListmonkConfig,
} from "./listmonk";

const originalFetch = globalThis.fetch;
const originalEnvironment = { ...process.env };

function restoreEnvironment() {
    for (const key of Object.keys(process.env)) {
        if (!(key in originalEnvironment)) delete process.env[key];
    }
    Object.assign(process.env, originalEnvironment);
    globalThis.fetch = originalFetch;
}

function config(): ListmonkConfig {
    return {
        baseUrl: "https://listmonk.example.test",
        username: "test-user",
        token: "test-token",
        registeredListId: 4,
        newsletterListId: 3,
    partialListId: 6,
        unsubscribersListId: 5,
        timeoutMs: 25,
    };
}

function json(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function listMembership(id: number) {
    return { id, subscription_status: "confirmed" };
}

function configureEnvironment() {
    process.env.LISTMONK_BASE_URL = "https://listmonk.example.test/";
    process.env.LISTMONK_API_USERNAME = "test-user";
    process.env.LISTMONK_API_TOKEN = "test-token";
    process.env.LISTMONK_REGISTERED_LIST_ID = "4";
    process.env.LISTMONK_NEWSLETTER_LIST_ID = "3";
    process.env.LISTMONK_PARTIAL_LIST_ID = "6";
    process.env.LISTMONK_UNSUBSCRIBERS_LIST_ID = "5";
}

test.afterEach(restoreEnvironment);

test("normalizes email and rejects incomplete Listmonk configuration", () => {
    assert.equal(normalizeListmonkEmail("  Reader@Example.Test "), "reader@example.test");
    assert.equal(getListmonkConfig({
        LISTMONK_BASE_URL: "https://listmonk.example.test",
        LISTMONK_API_USERNAME: "u",
        LISTMONK_API_TOKEN: "t",
    }).unsubscribersListId, 5, "the administrative unsubscribe list defaults to the approved List ID 5");
    assert.equal(getListmonkConfig({
        LISTMONK_BASE_URL: "https://listmonk.example.test",
        LISTMONK_API_USERNAME: "u",
        LISTMONK_API_TOKEN: "t",
    }).partialListId, 6, "the partial-registration tracking list defaults to approved List ID 6");
    assert.throws(() => getListmonkConfig({}), ListmonkConfigurationError);
    assert.throws(() => getListmonkConfig({
        LISTMONK_BASE_URL: "ftp://listmonk.example.test",
        LISTMONK_API_USERNAME: "u",
        LISTMONK_API_TOKEN: "t",
    }), /valid HTTP/);
});

test("builds an escaped Listmonk SQL expression for email lookup", () => {
    assert.equal(buildListmonkEmailQuery(" Reader@Example.Test "), "subscribers.email = 'reader@example.test'");
    assert.equal(buildListmonkEmailQuery("o'hara@example.test"), "subscribers.email = 'o''hara@example.test'");
});

test("normalizes only Daily x1 and Weekly x1 cadence values", () => {
    assert.equal(normalizeListmonkFrequency("Daily x1"), "daily");
    assert.equal(normalizeListmonkFrequency("Weekly x1"), "weekly");
    assert.equal(normalizeListmonkFrequency("daily"), "daily", "stored canonical values remain valid");
    assert.equal(normalizeListmonkFrequency("Monthly x1"), undefined);
    assert.equal(normalizeListmonkFrequency("monthly"), undefined);
    assert.equal(normalizeListmonkFrequency(undefined), undefined);
    assert.equal(normalizeListmonkFrequency("invalid"), undefined);
});

test("the low-level client rejects an Energdive create without its ownership marker", async () => {
    const client = new ListmonkClient(config(), async () => json({ data: { results: [] } }));
    await assert.rejects(
        client.upsert({ email: "missing-owner@example.test", status: "enabled", lists: [3], attribs: {} }),
        /sync_owner=energdive/
    );
});

test("controlled create never overwrites an existing or raced subscriber", async () => {
    const existing = { id: 61, email: "controlled@example.test", status: "enabled", lists: [listMembership(91)], attribs: { sync_owner: "energdive", external: true } };
    const existingRequests: Request[] = [];
    const existingClient = new ListmonkClient(config(), async (input, init) => {
        existingRequests.push(new Request(input, init));
        return json({ data: { results: [existing] } });
    });
    const found = await existingClient.createIfAbsent({ email: existing.email, status: "enabled", lists: [], attribs: { sync_owner: "energdive" } });
    assert.equal(found.action, "exists");
    assert.equal(found.subscriber.id, existing.id);
    assert.deepEqual(existingRequests.map((request) => request.method), ["GET"]);

    const raceRequests: Request[] = [];
    const raceClient = new ListmonkClient(config(), async (input, init) => {
        raceRequests.push(new Request(input, init));
        if (raceRequests.length === 1) return json({ data: { results: [] } });
        if (raceRequests.length === 2) return json({}, 409);
        return json({ data: { results: [existing] } });
    });
    const raced = await raceClient.createIfAbsent({ email: existing.email, status: "enabled", lists: [], attribs: { sync_owner: "energdive" } });
    assert.equal(raced.action, "exists");
    assert.deepEqual(raceRequests.map((request) => request.method), ["GET", "POST", "GET"]);
    assert.equal(raceRequests.filter((request) => request.method === "PUT").length, 0);
});

test("registered sync creates an eligible subscriber with list 4 and mapped attributes", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [] } });
        return json({ data: { id: 41, email: "member@example.test", status: "enabled", lists: [4] } }, 201);
    };

    const outcome = await syncRegisteredUserToListmonk({
        email: " Member@Example.Test ", first_name: "Asha", last_name: "Member",
        onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false,
        preferred_frequency: "weekly", preferred_formats: ["Insights", "Opinion"],
        industries: ["Renewables"], communities: ["Solar"], membership_id: "ENCL-1", source: "website",
    });

    assert.equal(outcome, "created");
    assert.equal(requests.length, 2);
    const lookupUrl = new URL(requests[0].url);
    assert.equal(lookupUrl.searchParams.get("query"), "subscribers.email = 'member@example.test'");
    assert.equal(lookupUrl.searchParams.get("page"), "1");
    assert.equal(lookupUrl.searchParams.get("per_page"), "20");
    assert.match(requests[0].headers.get("authorization") || "", /^Basic /);
    assert.equal(requests[1].method, "POST");
    const payload = await requests[1].json() as Record<string, unknown>;
    assert.equal(payload.email, "member@example.test");
    assert.equal(payload.name, "Asha Member");
    assert.deepEqual(payload.lists, [4]);
    assert.deepEqual(payload.attribs, {
        sync_owner: "energdive", subscriber_kind: "registered", registration_completed: true, verification_status: "verified", marketing_eligible: true,
        preferred_frequency: "weekly", preferred_formats: ["Insights", "Opinion"], industries: ["Renewables"],
        sub_industries: [], communities: ["Solar"], sub_communities: [], membership_id: "ENCL-1", source: "website",
    });
});

test("ineligible and partial registered profiles are excluded before any provider request", async () => {
    configureEnvironment();
    let calls = 0;
    globalThis.fetch = async () => { calls += 1; return json({}); };
    assert.equal(isRegisteredListmonkEligible({ email: "partial@example.test", onboarding_completed: false, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["News Briefing"] }), false);
    assert.equal(await syncRegisteredUserToListmonk({ email: "partial@example.test", onboarding_completed: false, verification_status: "verified", preferred_frequency: "daily", preferred_formats: ["News Briefing"] }), "skipped_ineligible");
    assert.equal(await syncRegisteredUserToListmonk({ email: "opted-out@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: true, preferred_frequency: "daily", preferred_formats: ["News Briefing"] }), "skipped_ineligible");
    assert.equal(calls, 0);
});

test("existing subscriber update retains unowned attributes and list memberships", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [{ id: 9, email: "reader@example.test", name: "Reader Name", status: "enabled", lists: [listMembership(99)], attribs: { sync_owner: "energdive", external_flag: true } }] } });
        return json({ data: { id: 9, email: "reader@example.test", name: "Reader Name", status: "enabled", lists: [listMembership(99), listMembership(3)] } });
    });
    const result = await client.upsert({ email: "reader@example.test", status: "enabled", lists: [3], attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only" } });
    assert.equal(result.action, "updated");
    assert.deepEqual(result.subscriber.lists, [99, 3], "Listmonk list objects normalize to numeric IDs internally");
    assert.equal(requests.length, 2);
    assert.equal(requests[1].method, "PUT");
    const payload = await requests[1].json() as Record<string, unknown>;
    assert.equal(payload.name, "Reader Name");
    assert.equal(payload.email, "reader@example.test");
    assert.equal(payload.status, "enabled");
    assert.deepEqual(payload.lists, [99, 3]);
    assert.deepEqual(payload.attribs, { sync_owner: "energdive", external_flag: true, subscriber_kind: "newsletter_only" });
});

test("EnergDive-owned subscribers can be updated without replacing unrelated attributes or memberships", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [{ id: 14, email: "owner@example.test", name: "Owner Name", status: "enabled", lists: [listMembership(3), listMembership(91)], attribs: { sync_owner: "energdive", external_note: "retain" } }] } });
        return json({ data: { id: 14, email: "owner@example.test", name: "Owner Name", status: "enabled", lists: [listMembership(4), listMembership(91)] } });
    };
    assert.equal(await syncRegisteredUserToListmonk({
        email: "owner@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false,
        preferred_frequency: "Weekly x1", preferred_formats: ["Insights"],
    }), "updated");
    const payload = await requests[1].json() as Record<string, unknown>;
    assert.equal(payload.name, "Owner Name");
    assert.deepEqual(payload.lists, [91, 4]);
    assert.equal((payload.attribs as Record<string, unknown>).external_note, "retain");
    assert.equal((payload.attribs as Record<string, unknown>).sync_owner, "energdive");
    assert.equal((payload.attribs as Record<string, unknown>).preferred_frequency, "weekly");
});

test("manually managed and other-system subscribers are never claimed or modified", async () => {
    configureEnvironment();
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
        for (const attribs of [{}, { sync_owner: "another-system", preferred_frequency: "weekly" }]) {
            const requests: Request[] = [];
            globalThis.fetch = async (input, init) => {
                requests.push(new Request(input, init));
                return json({ data: { results: [{ id: 31, email: "manual@example.test", status: "enabled", lists: [77], attribs }] } });
            };
            const result = await syncRegisteredUserToListmonk({
                email: "manual@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false,
                preferred_frequency: "daily", preferred_formats: ["News Briefing"],
            });
            assert.equal(result, "skipped_unowned");
            assert.equal(requests.length, 1);
            assert.equal(requests[0].method, "GET");
        }
        const output = JSON.stringify(warnings);
        assert.match(output, /ownership_marker_missing/);
        assert.match(output, /ownership_conflict/);
        assert.ok(!output.includes("manual@example.test"));
    } finally {
        console.warn = originalWarn;
    }
});

test("a website account can remain newsletter-only until full onboarding eligibility", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length <= 2) return json({ data: { results: [] } });
        return json({ data: { id: 45, email: "account@example.test", name: "account@example.test", status: "enabled", lists: [listMembership(3)] } }, 201);
    };
    assert.equal(await syncNewsletterSubscriberToListmonk({
        email: "account@example.test", frequency: "Daily x1", preferences: ["News Briefing"],
    }), "created");
    const payload = await requests[2].json() as Record<string, unknown>;
    assert.deepEqual(payload.lists, [3]);
    assert.equal(payload.name, "account@example.test", "newsletter creates use the documented email fallback when no name exists");
    assert.equal((payload.attribs as Record<string, unknown>).subscriber_kind, "newsletter_only");
    assert.equal((payload.attribs as Record<string, unknown>).sync_owner, "energdive");
    assert.equal(isRegisteredListmonkEligible({
        email: "account@example.test", onboarding_completed: false, verification_status: "verified",
        content_digest_opted_out: false, preferred_frequency: "Daily x1", preferred_formats: ["News Briefing"],
    }), false, "email verification alone cannot grant registered membership");
});

test("completed registration supersedes the Energdive newsletter-only list without removing unowned lists", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [{ id: 18, email: "member@example.test", name: "Member Name", status: "enabled", lists: [listMembership(3), listMembership(71)], attribs: { sync_owner: "energdive", external_flag: true } }] } });
        return json({ data: { id: 18, email: "member@example.test", name: "Member Name", status: "enabled", lists: [listMembership(4), listMembership(71)] } });
    };
    await syncRegisteredUserToListmonk({
        email: "member@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false,
        preferred_frequency: "daily", preferred_formats: ["News Briefing"],
    });
    const payload = await requests[1].json() as Record<string, unknown>;
    assert.deepEqual(payload.lists, [71, 4]);
    assert.equal(payload.name, "Member Name");
    assert.deepEqual(payload.attribs, {
        sync_owner: "energdive", external_flag: true, subscriber_kind: "registered", registration_completed: true, verification_status: "verified", marketing_eligible: true,
        preferred_frequency: "daily", preferred_formats: ["News Briefing"], industries: [], sub_industries: [],
        communities: [], sub_communities: [], membership_id: "", source: "website",
    });
});

test("newsletter sync uses list 3 and never downgrades an existing registered subscriber", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        return json({ data: { results: [{ id: 7, email: "member@example.test", status: "enabled", lists: [4], attribs: { sync_owner: "energdive", subscriber_kind: "registered" } }] } });
    };
    assert.equal(await syncNewsletterSubscriberToListmonk({ email: "member@example.test", frequency: "Daily x1", preferences: ["News Briefing"] }), "skipped_registered");
    assert.equal(requests.length, 1);
});

test("newsletter-only profile refresh updates List 3 attributes without promotion or creation", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [{
            id: 73, email: "newsletter-profile@example.test", name: "Newsletter Reader", status: "enabled",
            lists: [listMembership(3), listMembership(91)],
            attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only", external_flag: true },
        }] } });
        return json({ data: { id: 73, email: "newsletter-profile@example.test", name: "Newsletter Reader", status: "enabled", lists: [listMembership(3), listMembership(91)] } });
    };
    assert.equal(await refreshNewsletterOnlyProfileInListmonk({
        email: "newsletter-profile@example.test", onboarding_completed: false, verification_status: "verified",
        preferred_frequency: "Weekly x1", preferred_formats: ["Insights", "News Briefing"], communities: ["Solar"],
    }), "updated");
    assert.deepEqual(requests.map((request) => request.method), ["GET", "PUT"]);
    const payload = await requests[1].json() as Record<string, unknown>;
    assert.deepEqual(payload.lists, [3, 91]);
    assert.ok(!(payload.lists as number[]).includes(4));
    assert.equal((payload.attribs as Record<string, unknown>).subscriber_kind, "newsletter_only");
    assert.equal((payload.attribs as Record<string, unknown>).preferred_frequency, "weekly");
    assert.equal((payload.attribs as Record<string, unknown>).external_flag, true);
});

test("newsletter-only profile refresh does not claim, reactivate, or replace protected subscribers", async () => {
    configureEnvironment();
    for (const subscriber of [
        { id: 74, email: "manual-profile@example.test", status: "enabled", lists: [listMembership(3)], attribs: {} },
        { id: 75, email: "blocked-profile@example.test", status: "blocklisted", lists: [listMembership(3), listMembership(5)], attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only" } },
        { id: 76, email: "registered-profile@example.test", status: "enabled", lists: [listMembership(4)], attribs: { sync_owner: "energdive", subscriber_kind: "registered", registration_completed: true } },
    ]) {
        const requests: Request[] = [];
        globalThis.fetch = async (input, init) => {
            requests.push(new Request(input, init));
            return json({ data: { results: [subscriber] } });
        };
        const result = await refreshNewsletterOnlyProfileInListmonk({
            email: subscriber.email, preferred_frequency: "daily", preferred_formats: ["News Briefing"],
        });
        assert.ok(["skipped_unowned", "skipped_blocklisted", "skipped_registered"].includes(result));
        assert.deepEqual(requests.map((request) => request.method), ["GET"]);
    }
});

test("blocklisted subscribers are never reactivated and unsubscribe blocklists owned subscribers while preserving memberships", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        requests.push(new Request(input, init));
        return json({ data: { results: [{ id: 12, email: "blocked@example.test", status: "blocklisted", lists: [3] }] } });
    });
    const result = await client.upsert({ email: "blocked@example.test", status: "enabled", lists: [3], attribs: { sync_owner: "energdive", source: "website" } });
    assert.equal(result.action, "skipped_blocklisted");
    assert.equal(requests.length, 1);

    configureEnvironment();
    const unsubscribeRequests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        unsubscribeRequests.push(new Request(input, init));
        if (unsubscribeRequests.length === 1) return json({ data: { results: [{ id: 22, email: "reader@example.test", name: "Reader", status: "enabled", lists: [listMembership(3), listMembership(82)], attribs: { sync_owner: "energdive", external_flag: true } }] } });
        return new Response(null, { status: 204 });
    };
    assert.equal(await blocklistListmonkSubscriber("reader@example.test"), "blocklisted");
    assert.equal(unsubscribeRequests[1].url, "https://listmonk.example.test/api/subscribers/22/blocklist");
    assert.equal(unsubscribeRequests[1].method, "PUT");
    assert.equal(unsubscribeRequests[2].url, "https://listmonk.example.test/api/subscribers/lists");
    assert.equal(unsubscribeRequests[2].method, "PUT");
    assert.deepEqual(await unsubscribeRequests[2].json(), {
        ids: [22], action: "add", target_list_ids: [5], status: "confirmed",
    });
});

test("unsubscribe ownership conflicts and unknown subscribers are redacted and never modified", async () => {
    configureEnvironment();
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
        for (const attribs of [{}, { sync_owner: "another-system" }]) {
            const requests: Request[] = [];
            globalThis.fetch = async (input, init) => {
                requests.push(new Request(input, init));
                return json({ data: { results: [{ id: 70, email: "manual-unsubscribe@example.test", status: "enabled", lists: [listMembership(3)], attribs }] } });
            };
            assert.equal(await blocklistListmonkSubscriber("manual-unsubscribe@example.test"), "skipped_unowned");
            assert.equal(requests.length, 1);
        }
        globalThis.fetch = async () => json({ data: { results: [] } });
        assert.equal(await blocklistListmonkSubscriber("not-found@example.test"), "not_found");
        const output = JSON.stringify(warnings);
        assert.match(output, /ownership_marker_missing/);
        assert.match(output, /ownership_conflict/);
        assert.match(output, /subscriber_not_found/);
        assert.ok(!output.includes("manual-unsubscribe@example.test"));
        assert.ok(!output.includes("not-found@example.test"));
    } finally {
        console.warn = originalWarn;
    }
});

test("unsubscribe partial failures attempt both operations and produce redacted operation-specific reconciliation", async () => {
    configureEnvironment();
    const warnings: unknown[][] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args);
    try {
        const ownedLookup = () => json({ data: { results: [{ id: 52, email: "suppressed@example.test", status: "enabled", lists: [listMembership(3), listMembership(71)], attribs: { sync_owner: "energdive", external: true } }] } });
        let calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) return ownedLookup();
            if (calls === 2) return new Response(null, { status: 204 });
            return json({ internal: "do-not-log" }, 503);
        };
        await assert.rejects(blocklistListmonkSubscriber("suppressed@example.test"), /HTTP 503/);
        assert.equal(calls, 3, "the reporting-list operation is still attempted after blocklist success");
        const output = JSON.stringify(warnings);
        assert.match(output, /unsubscriber_list_add_failed/);
        assert.doesNotMatch(output, /blocklist_failed/);
        assert.equal((output.match(/unsubscriber_list_add_failed/g) || []).length, 1);
        assert.ok(!output.includes("suppressed@example.test"));
        assert.ok(!output.includes("do-not-log"));

        warnings.length = 0;
        calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) return ownedLookup();
            if (calls === 2) return json({ internal: "do-not-log" }, 503);
            return new Response(null, { status: 204 });
        };
        await assert.rejects(blocklistListmonkSubscriber("suppressed@example.test"), /HTTP 503/);
        assert.equal(calls, 3, "the reporting-list operation is attempted after a blocklist failure");
        const blocklistOnly = JSON.stringify(warnings);
        assert.match(blocklistOnly, /blocklist_failed/);
        assert.doesNotMatch(blocklistOnly, /unsubscriber_list_add_failed/);
        assert.equal((blocklistOnly.match(/blocklist_failed/g) || []).length, 1);

        warnings.length = 0;
        calls = 0;
        globalThis.fetch = async () => {
            calls += 1;
            if (calls === 1) return ownedLookup();
            return json({ internal: "do-not-log" }, 503);
        };
        await assert.rejects(blocklistListmonkSubscriber("suppressed@example.test"), /HTTP 503/);
        assert.equal(calls, 3);
        const bothFailed = JSON.stringify(warnings);
        assert.match(bothFailed, /blocklist_failed/);
        assert.match(bothFailed, /unsubscriber_list_add_failed/);
        assert.equal((bothFailed.match(/blocklist_failed/g) || []).length, 1);
        assert.equal((bothFailed.match(/unsubscriber_list_add_failed/g) || []).length, 1);
        assert.ok(!bothFailed.includes("suppressed@example.test"));
        assert.ok(!bothFailed.includes("do-not-log"));
    } finally {
        console.warn = originalWarn;
    }
});

test("blocklisted newsletter and registered syncs make no mutation and retain list 5", async () => {
    configureEnvironment();
    for (const sync of [
        () => syncNewsletterSubscriberToListmonk({ email: "blocked@example.test", frequency: "Daily x1", preferences: ["News Briefing"] }),
        () => syncRegisteredUserToListmonk({
            email: "blocked@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false,
            preferred_frequency: "daily", preferred_formats: ["News Briefing"],
        }),
        () => syncPartialSubscriberToListmonk({ email: "blocked@example.test", source: "brevo_partial_migration" }),
    ]) {
        const requests: Request[] = [];
        globalThis.fetch = async (input, init) => {
            requests.push(new Request(input, init));
            return json({ data: { results: [{ id: 88, email: "blocked@example.test", status: "blocklisted", lists: [listMembership(3), listMembership(5), listMembership(93)], attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only" } }] } });
        };
        assert.equal(await sync(), "skipped_blocklisted");
        assert.ok(requests.every((request) => request.method === "GET"));
        assert.ok(!requests.some((request) => request.url.includes("/lists")), "a normal sync cannot remove List 5");
    }
});

test("partial migration support creates List 6 only and never treats it as a newsletter audience", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [] } });
        return json({ data: { id: 106, email: "partial@example.test", status: "enabled", lists: [listMembership(6)], attribs: { sync_owner: "energdive", subscriber_kind: "partial" } } }, 201);
    };
    assert.equal(await syncPartialSubscriberToListmonk({ email: "partial@example.test", source: "brevo_partial_migration" }), "created");
    const payload = await requests[1].json() as { lists: number[]; attribs: Record<string, unknown> };
    assert.deepEqual(payload.lists, [6]);
    assert.equal(payload.attribs.subscriber_kind, "partial");
    assert.equal(payload.attribs.sync_owner, "energdive");
});

test("normal audience sync payloads never target the administrative unsubscribe list", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length <= 2) return json({ data: { results: [] } });
        return json({ data: { id: requests.length, email: "audience@example.test", status: "enabled", lists: [listMembership(3)] } }, 201);
    };
    await syncNewsletterSubscriberToListmonk({ email: "audience@example.test", frequency: "daily", preferences: ["News Briefing"] });
    const newsletterPayload = await requests[2].json() as Record<string, unknown>;
    assert.deepEqual(newsletterPayload.lists, [3]);
    assert.ok(!(newsletterPayload.lists as number[]).includes(5));
});

test("a duplicate create race performs one re-read and updates the winner without POST retry", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [] } });
        if (requests.length === 2) return json({ message: "already exists" }, 409);
        if (requests.length === 3) return json({ data: { results: [{ id: 55, email: "race@example.test", status: "enabled", lists: [], attribs: { sync_owner: "energdive" } }] } });
        return json({ data: { id: 55, email: "race@example.test", status: "enabled", lists: [3] } });
    });
    const result = await client.upsert({ email: "race@example.test", status: "enabled", lists: [3], attribs: { sync_owner: "energdive" } });
    assert.equal(result.action, "updated");
    assert.deepEqual(requests.map((request) => request.method), ["GET", "POST", "GET", "PUT"]);
});

test("HTTP, network, and timeout failures are safe and do not expose provider bodies", async () => {
    const httpClient = new ListmonkClient(config(), async () => json({ token: "never include this" }, 401));
    await assert.rejects(httpClient.findByEmail("reader@example.test"), (error: unknown) => {
        assert.ok(error instanceof ListmonkApiError);
        assert.equal(error.httpStatus, 401);
        assert.equal(error.method, "GET");
        assert.equal(error.endpointCategory, "subscriber_lookup");
        assert.equal(error.message, "Listmonk API request failed (HTTP 401)");
        return true;
    });
    const networkClient = new ListmonkClient(config(), async () => { throw new Error("connection reset"); });
    await assert.rejects(networkClient.findByEmail("reader@example.test"), /Listmonk request failed/);
    const timeoutClient = new ListmonkClient({ ...config(), timeoutMs: 1 }, async (_input, init) => new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    await assert.rejects(timeoutClient.findByEmail("reader@example.test"), /timed out/);
});

test("preconfirmSubscriptions adds preconfirm_subscriptions=true only when requested and read-only preflight helpers issue GET only", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        requests.push(new Request(input, init));
        const url = String(input);
        if (url.includes("/api/lists")) return json({ data: { results: [{ id: 7, name: "ENERGDIVE Legacy / Unclassified", type: "private", optin: "single" }], total: 1 } });
        if (url.includes("/api/campaigns")) return json({ data: { results: [{ id: 1, name: "Draft", status: "draft", lists: [{ id: 1 }] }], total: 1 } });
        if (url.includes("/api/settings")) return json({ data: { "app.send_optin_confirmation": false, smtp: [{ enabled: false, password: "secret" }], messengers: [] } });
        if (requests.length <= 4) return json({ data: { results: [] } });
        return json({ data: { id: 90, email: "preconfirm@example.test", status: "enabled", lists: [7] } }, 201);
    });

    const lists = await client.getLists();
    const campaigns = await client.getCampaigns();
    const settings = await client.getSettings();
    assert.equal(lists[0].id, 7);
    assert.deepEqual(campaigns[0].lists, [1]);
    assert.deepEqual(settings, { sendOptinConfirmation: false, smtpEnabledCount: 0, enabledMessengersCount: 0 });
    assert.equal(JSON.stringify(settings).includes("secret"), false);
    assert.deepEqual(requests.map(r => r.method), ["GET", "GET", "GET"]);

    await client.upsert(
        { email: "preconfirm@example.test", status: "enabled", lists: [7], attribs: { sync_owner: "energdive" } },
        { preconfirmSubscriptions: true }
    );
    const postPayload = await requests[4].json() as Record<string, unknown>;
    assert.equal(postPayload.preconfirm_subscriptions, true);
});

test("subscriber discovery paginates across pages and treats List 5 membership as suppressed", async () => {
    const requests: Request[] = [];
    const page1 = Array.from({ length: 2 }, (_, idx) => ({
        id: idx + 1,
        email: `reader${idx + 1}@example.test`,
        status: "enabled",
        lists: [listMembership(3)],
        attribs: { sync_owner: "energdive", preferred_frequency: "daily" },
    }));
    const page2 = [
        {
            id: 3,
            email: "reader3@example.test",
            status: "enabled",
            lists: [listMembership(4)],
            attribs: { sync_owner: "energdive", preferred_frequency: "weekly" },
        },
        {
            id: 4,
            email: "suppressed-list5@example.test",
            status: "enabled",
            lists: [listMembership(3), listMembership(5)],
            attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only" },
        },
    ];
    const client = new ListmonkClient(config(), async (input, init) => {
        const req = new Request(input, init);
        requests.push(req);
        const url = new URL(req.url);
        if (url.searchParams.get("query")) {
            return json({ data: { results: [page2[1]], total: 1 } });
        }
        const page = Number(url.searchParams.get("page") || "1");
        return json({ data: { results: page === 1 ? page1 : page2, total: 4 } });
    });

    const all = await client.getAllSubscribers({ listIds: [3, 4], perPage: 2 });
    assert.equal(all.length, 4);
    assert.equal(requests.filter((r) => !new URL(r.url).searchParams.get("query")).length, 2);

    const updateResult = await client.upsert({
        email: "suppressed-list5@example.test",
        status: "enabled",
        lists: [3],
        attribs: { sync_owner: "energdive", subscriber_kind: "newsletter_only" },
    });
    assert.equal(updateResult.action, "skipped_blocklisted");
    assert.ok(requests.every((r) => r.method === "GET"));
});

test("campaign creation and sending supports HTML, scheduling, and refuses restricted lists (5, 6, 7)", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        const req = new Request(input, init);
        requests.push(req);
        if (req.url.endsWith("/api/campaigns") && req.method === "POST") {
            return json({ data: { id: 88, name: "Daily Digest", status: "draft", lists: [3, 4] } });
        }
        if (req.url.endsWith("/api/campaigns/88/status") && req.method === "PUT") {
            const body = await req.json() as { status: string };
            return json({ data: { id: 88, name: "Daily Digest", status: body.status, lists: [3, 4] } });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const running = await client.createAndSendCampaign({
        name: "Daily Digest",
        subject: "Energy News Today",
        lists: [3, 4],
        body: "<h1>Today</h1>",
        fromEmail: "ENERGDIVE Intelligence <insights@updates.energdive.com>",
        tags: ["digest", "daily"],
    });
    assert.equal(running.id, 88);
    assert.equal(running.status, "running");
    const createPayload = await requests[0].json() as Record<string, unknown>;
    assert.equal(createPayload.subject, "Energy News Today");
    assert.equal(createPayload.content_type, "html");
    assert.deepEqual(createPayload.lists, [3, 4]);
    assert.deepEqual(createPayload.tags, ["digest", "daily"]);
    assert.equal(createPayload.from_email, "ENERGDIVE Intelligence <insights@updates.energdive.com>");

    const scheduled = await client.createAndSendCampaign({
        name: "Scheduled Promo",
        subject: "Upcoming Summit",
        lists: [3],
        body: "<p>Register</p>",
        sendAt: "2026-12-10T11:30:00Z",
    });
    assert.equal(scheduled.status, "scheduled");

    for (const restricted of [5, 6, 7]) {
        await assert.rejects(
            client.createAndSendCampaign({
                name: "Blocked",
                subject: "Blocked",
                lists: [restricted],
                body: "<p>No</p>",
            }),
            /restricted Listmonk list/
        );
    }
});

test("transactional /api/tx supports auto-discovered templates and multipart attachments", async () => {
    const requests: Request[] = [];
    const client = new ListmonkClient(config(), async (input, init) => {
        const req = new Request(input, init);
        requests.push(req);
        if (req.url.endsWith("/api/templates") && req.method === "GET") {
            return json({ data: [{ id: 5, name: "energdive-marketing-html", type: "tx" }, { id: 7, name: "energdive-marketing-html-v2", type: "tx" }] });
        }
        if (req.url.endsWith("/api/templates") && req.method === "POST") {
            const body = await req.clone().json();
            assert.equal(body.name, "energdive-marketing-html-v3");
            assert.equal(body.body, "{{ .Tx.Data.htmlContent | Safe }}");
            return json({ data: { id: 77, name: "energdive-marketing-html-v3", type: "tx" } });
        }
        if (req.url.endsWith("/api/tx") && req.method === "POST") {
            return json({ data: { message_id: "tx-77" } });
        }
        throw new Error(`Unexpected request: ${req.method} ${req.url}`);
    });

    const first = await client.sendTransactional({
        subscriberEmail: "reader@example.test",
        subject: "Welcome",
        fromEmail: "ENERGDIVE <insights@updates.energdive.com>",
        data: { subject: "Welcome", htmlContent: "<p>Hello</p>" },
    });
    assert.equal(first.messageId, "tx-77");
    assert.deepEqual(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`), [
        "GET /api/templates",
        "POST /api/templates",
        "POST /api/tx",
    ]);

    const second = await client.sendTransactional({
        subscriberEmail: "reader@example.test",
        subject: "With PDF",
        data: { subject: "With PDF", htmlContent: "<p>Attached</p>" },
        attachments: [{ name: "brief.pdf", content: Buffer.from("%PDF-1.4").toString("base64"), contentType: "application/pdf" }],
    });
    assert.equal(second.messageId, "tx-77");
    assert.equal(requests.length, 4, "template ID is cached after initial resolution");
    assert.match(requests[3].headers.get("content-type") || "", /multipart\/form-data/);
});

test("live partial tracking creates only in private list 6 and never sends opt-in confirmation", async () => {
    configureEnvironment();
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        const req = new Request(input, init); requests.push(req);
        if (new URL(req.url).pathname === "/api/lists") return json({data: [{id:6,name:"Partial",type:"private",optin:"single"}]});
        if (req.method === "POST") return json({data:{id:10,email:"new@example.test",status:"enabled",lists:[listMembership(6)]}});
        return json({data:{results:[]}});
    };
    assert.equal(await trackRegistrationContactInListmonk({email:"new@example.test",name:"New Contact"}), "created");
    const request=requests.find(r => r.method==="POST")!;
    const body=await request.json() as Record<string, unknown>;
    assert.deepEqual(body.lists,[6]);
    assert.equal(body.preconfirm_subscriptions,true);
    assert.equal((body.attribs as Record<string,unknown>).marketing_eligible,false);
    assert.ok(requests.every(r=>!r.url.includes("/campaigns")&&!r.url.includes("/api/tx")));
});
test("partial tracking never changes registered, newsletter, suppressed or unowned contacts", async () => {
    configureEnvironment();
    for(const fixture of [
        {status:"enabled",list:4,owner:"energdive",expected:"exists"},
        {status:"enabled",list:3,owner:"energdive",expected:"exists"},
        {status:"blocklisted",list:5,owner:"energdive",expected:"skipped_blocklisted"},
        {status:"enabled",list:91,owner:"other",expected:"skipped_unowned"},
    ]) {
        const requests: Request[]=[];
        globalThis.fetch=async(input,init)=>{requests.push(new Request(input,init));return json({data:{results:[{id:4,email:"existing@example.test",status:fixture.status,lists:[listMembership(fixture.list)],attribs:{sync_owner:fixture.owner}}]}});};
        assert.equal(await trackRegistrationContactInListmonk({email:"existing@example.test"}),fixture.expected);
        assert.equal(requests.length,1);
        assert.equal(requests[0].method,"GET");
    }
});
test("explicit list-level unsubscribe prevents promotion into a registered audience", async () => {
    configureEnvironment(); const requests: Request[]=[];
    globalThis.fetch=async(input,init)=>{requests.push(new Request(input,init));return json({data:{results:[{id:7,email:"unsub@example.test",status:"enabled",lists:[{id:3,subscription_status:"unsubscribed"}],attribs:{sync_owner:"energdive"}}]}});};
    assert.equal(await syncRegisteredUserToListmonk({email:"unsub@example.test",onboarding_completed:true,verification_status:"verified",preferred_frequency:"daily",preferred_formats:["News Briefing"]}),"skipped_blocklisted");
    assert.ok(requests.every(r=>r.method==="GET"));
});

test("placeholder Listmonk host is rejected before any credentials are sent",()=>{
    assert.throws(()=>getListmonkConfig({LISTMONK_BASE_URL:"https://your-listmonk-domain.com",LISTMONK_API_USERNAME:"u",LISTMONK_API_TOKEN:"t"}),ListmonkConfigurationError);
});
