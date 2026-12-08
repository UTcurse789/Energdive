import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
    applyBrevoListmonkMigrationPlan,
    assertZeroEmailMigrationSafety,
    buildBrevoListmonkMigrationPlan,
    LISTMONK_MIGRATION_DESTINATIONS,
    type BrevoListmonkMigrationSnapshot,
} from "./brevo-listmonk-migration";
import { ListmonkClient, type ListmonkConfig } from "./listmonk";

const config: ListmonkConfig = {
    baseUrl: "https://listmonk.example.test",
    username: "fixture-user",
    token: "fixture-token",
    registeredListId: 4,
    newsletterListId: 3,
    partialListId: 6,
    unsubscribersListId: 5,
    holdingListId: 7,
    timeoutMs: 50,
};

function json(payload: unknown, status = 200): Response {
    return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function fixture(overrides: Partial<BrevoListmonkMigrationSnapshot> = {}): BrevoListmonkMigrationSnapshot {
    return {
        version: 1,
        listFixtures: Object.values(LISTMONK_MIGRATION_DESTINATIONS),
        brevoContacts: [],
        ...overrides,
    };
}

test("historical migration enforces suppression, registered, partial, then newsletter precedence", () => {
    const { candidates, report } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [
            { email: "MEMBER@example.test", listIds: [7, 24], marketingConsent: true },
            { email: "member@example.test", listIds: [24], attributes: { COMMUNITY: "Solar" } },
            { email: "partial@example.test", listIds: [21, 24], marketingConsent: false },
            { email: "suppressed@example.test", listIds: [7, 8], marketingConsent: true },
            { email: "newsletter@example.test", listIds: [24], marketingConsent: true },
            { email: "no-consent@example.test", listIds: [24] },
        ],
        canonicalProfiles: [{
            email: "member@example.test", onboarding_completed: true, verification_status: "verified",
            content_digest_opted_out: false, preferred_frequency: "Daily x1", preferred_formats: ["News Briefing"], marketingConsent: true,
        }],
    }), "a".repeat(64));
    assert.equal(candidates.length, 5, "duplicate source rows collapse by normalized email");
    assert.equal(candidates.find(candidate => candidate.email === "member@example.test")?.classification, "registered");
    assert.deepEqual(candidates.find(candidate => candidate.email === "member@example.test")?.targetLists, [3, 4]);
    assert.equal(candidates.find(candidate => candidate.email === "partial@example.test")?.classification, "partial");
    assert.deepEqual(candidates.find(candidate => candidate.email === "partial@example.test")?.targetLists, [6, 7]);
    assert.equal(candidates.find(candidate => candidate.email === "suppressed@example.test")?.classification, "suppressed");
    assert.deepEqual(candidates.find(candidate => candidate.email === "suppressed@example.test")?.targetLists, [5]);
    assert.equal(candidates.find(candidate => candidate.email === "newsletter@example.test")?.classification, "newsletter_only");
    assert.deepEqual(candidates.find(candidate => candidate.email === "newsletter@example.test")?.targetLists, [3]);
    assert.equal(candidates.find(candidate => candidate.email === "no-consent@example.test")?.classification, "unclassified");
    assert.deepEqual(candidates.find(candidate => candidate.email === "no-consent@example.test")?.targetLists, [7]);
    assert.equal(report.duplicateRowsCollapsed, 1);
    assert.equal(report.listReconciliation.destinationLists.totalUniqueRepresented, 5);
    assert.equal(report.listReconciliation.destinationLists.campaignEligibleContacts, 2);
    assert.equal(report.listReconciliation.destinationLists.multiListContacts, 2);
    assert.equal(JSON.stringify(report).includes("member@example.test"), false, "reports contain fingerprints, not email addresses");
});

test("migration rejects a snapshot that does not locally verify the approved List 6 fixture", () => {
    const invalid = fixture({ listFixtures: Object.values(LISTMONK_MIGRATION_DESTINATIONS).filter(list => list.id !== 6) });
    assert.throws(() => buildBrevoListmonkMigrationPlan(invalid, "b".repeat(64)), /List 6/);
});

test("migration preserves manual contacts and never issues an update or ownership claim", async () => {
    const { candidates } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [{ email: "manual@example.test", listIds: [24], marketingConsent: true }],
    }), "c".repeat(64));
    const requests: Request[] = [];
    const client = new ListmonkClient(config, async (input, init) => {
        requests.push(new Request(input, init));
        return json({ data: { results: [{ id: 44, email: "manual@example.test", status: "enabled", lists: [{ id: 91 }], attribs: { source: "manual" } }] } });
    });
    const outcomes = await applyBrevoListmonkMigrationPlan(candidates, client);
    assert.deepEqual(outcomes.map(outcome => outcome.result), ["skipped_unowned"]);
    assert.deepEqual(requests.map(request => request.method), ["GET"]);
});

test("registered migration removes only Energdive classification lists and retains unrelated memberships and attributes", async () => {
    const { candidates } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [{ email: "member@example.test", listIds: [7], marketingConsent: true }],
        canonicalProfiles: [{ email: "member@example.test", onboarding_completed: true, verification_status: "verified", content_digest_opted_out: false, preferred_frequency: "weekly", preferred_formats: ["Insights"], marketingConsent: true }],
    }), "d".repeat(64));
    const requests: Request[] = [];
    const client = new ListmonkClient(config, async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length <= 2) return json({ data: { results: [{ id: 45, email: "member@example.test", name: "Manual Name", status: "enabled", lists: [{ id: 3 }, { id: 6 }, { id: 91 }], attribs: { sync_owner: "energdive", external_note: "retain" } }] } });
        return json({ data: { id: 45, email: "member@example.test", name: "Manual Name", status: "enabled", lists: [{ id: 4 }, { id: 91 }], attribs: {} } });
    });
    const outcomes = await applyBrevoListmonkMigrationPlan(candidates, client);
    assert.equal(outcomes[0].result, "updated");
    const payload = await requests[2].json() as { lists: number[]; attribs: Record<string, unknown>; name: string };
    assert.deepEqual(payload.lists, [91, 4]);
    assert.equal(payload.attribs.external_note, "retain");
    assert.equal(payload.attribs.sync_owner, "energdive");
    assert.equal(payload.name, "Manual Name");
});

test("suppression wins, blocklists owned contacts, and adds only the administrative List 5", async () => {
    const { candidates } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [{ email: "suppressed@example.test", listIds: [8, 24], marketingConsent: true }],
    }), "e".repeat(64));
    const requests: Request[] = [];
    const client = new ListmonkClient(config, async (input, init) => {
        requests.push(new Request(input, init));
        if (requests.length === 1) return json({ data: { results: [{ id: 46, email: "suppressed@example.test", status: "enabled", lists: [{ id: 3 }, { id: 91 }], attribs: { sync_owner: "energdive", external: true } }] } });
        return new Response(null, { status: 204 });
    });
    const outcomes = await applyBrevoListmonkMigrationPlan(candidates, client);
    assert.equal(outcomes[0].result, "blocklisted");
    assert.match(requests[1].url, /\/blocklist$/);
    const listPayload = await requests[2].json() as { target_list_ids: number[]; ids: number[] };
    assert.deepEqual(listPayload, { ids: [46], action: "add", target_list_ids: [5], status: "confirmed" });
});

test("blocklisted Listmonk contacts cannot be reactivated by active migration classifications", async () => {
    const { candidates } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [{ email: "blocked@example.test", listIds: [24], marketingConsent: true }],
    }), "f".repeat(64));
    const requests: Request[] = [];
    const client = new ListmonkClient(config, async (input, init) => {
        requests.push(new Request(input, init));
        return json({ data: { results: [{ id: 47, email: "blocked@example.test", status: "blocklisted", lists: [{ id: 5 }], attribs: { sync_owner: "energdive" } }] } });
    });
    const outcomes = await applyBrevoListmonkMigrationPlan(candidates, client);
    assert.deepEqual(outcomes.map(outcome => outcome.result), ["skipped_blocklisted"]);
    assert.deepEqual(requests.map(request => request.method), ["GET"]);
});

test("List 6 partial candidates never become digest recipients because digest discovery has no Listmonk input", () => {
    const { candidates } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [{ email: "partial@example.test", listIds: [21] }],
    }), "0".repeat(64));
    assert.equal(candidates[0].operation, "create_or_update_partial");
    assert.equal(candidates[0].classification, "partial");
    const selectorSource = readFileSync(new URL("./briefing-subscribers.ts", import.meta.url), "utf8");
    assert.doesNotMatch(selectorSource, /listmonk/i);
    assert.match(selectorSource, /FROM users WHERE onboarding_completed = true AND verification_status = 'verified'/);
    assert.match(selectorSource, /FROM subscribe_letterbox/);
});

test("unclassified contacts route to private holding List 7 with preconfirm_subscriptions=true and preserve brevo_source_lists", async () => {
    const { candidates, report } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [
            { email: "unverified-list24@example.test", listIds: [24] },
            { email: "unverified-list7@example.test", listIds: [7] },
        ],
    }), "1".repeat(64));

    assert.equal(report.counts.unclassified, 2);
    assert.equal(report.listReconciliation.destinationLists.list7Holding, 2);
    assert.equal(report.listReconciliation.destinationLists.campaignEligibleContacts, 0);

    const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const client = new ListmonkClient(config, async (input, init) => {
        const req = new Request(input, init);
        const body = req.method === "POST" || req.method === "PUT" ? await req.json() as Record<string, unknown> : null;
        requests.push({ method: req.method, url: req.url, body });
        if (req.method === "GET") return json({ data: { results: [] } });
        return json({ data: { id: 201, email: "created@example.test", status: "enabled", lists: [7] } }, 201);
    });

    const outcomes = await applyBrevoListmonkMigrationPlan(candidates, client);
    assert.deepEqual(outcomes.map(o => o.result), ["created", "created"]);
    const posts = requests.filter(r => r.method === "POST");
    assert.equal(posts.length, 2);
    for (const post of posts) {
        assert.deepEqual(post.body?.lists, [7]);
        assert.equal(post.body?.preconfirm_subscriptions, true);
        const attribs = post.body?.attribs as Record<string, unknown>;
        assert.equal(attribs.subscriber_kind, "unclassified");
        assert.equal(attribs.marketing_eligible, false);
        assert.equal(attribs.registration_completed, false);
    }
    assert.deepEqual((posts[0].body?.attribs as Record<string, unknown>).brevo_source_lists, [24]);
    assert.deepEqual((posts[1].body?.attribs as Record<string, unknown>).brevo_source_lists, [7]);
    assert.equal(requests.some(r => /\/(optin|tx)/.test(r.url)), false, "never calls opt-in or transactional email endpoints");
});

test("zero-email safety preflight passes only when SMTP/opt-in confirmation are disabled, lists 5/6/7 are private single-optin, and no active campaigns exist", async () => {
    const safeLists = [
        { id: 3, name: "ENERGDIVE Newsletter Subscriber", type: "public", optin: "single" },
        { id: 4, name: "ENERGDIVE SUBSCRIBER", type: "public", optin: "single" },
        { id: 5, name: "ENERGDIVE Unsubscribers", type: "private", optin: "single" },
        { id: 6, name: "ENERGDIVE Partial Subscriber", type: "private", optin: "single" },
        { id: 7, name: "ENERGDIVE Legacy / Unclassified", type: "private", optin: "single" },
    ];
    const safeClient = new ListmonkClient(config, async (input) => {
        const url = String(input);
        if (url.includes("/api/lists")) return json({ data: { results: safeLists, total: 5 } });
        if (url.includes("/api/campaigns")) return json({ data: { results: [{ id: 1, name: "Draft", status: "draft", lists: [3, 4] }], total: 1 } });
        return json({ data: { "app.send_optin_confirmation": false, smtp: [{ enabled: false }], messengers: [] } });
    });

    const audit = await assertZeroEmailMigrationSafety(safeClient);
    assert.deepEqual(audit, {
        verifiedLists: [3, 4, 5, 6, 7],
        smtpEnabledCount: 0,
        sendOptinConfirmation: false,
        enabledMessengersCount: 0,
        blockingCampaignCount: 0,
    });

    const unsafeCases: Array<{ label: string; lists?: unknown[]; campaigns?: unknown[]; settings?: Record<string, unknown>; match: RegExp }> = [
        {
            label: "double opt-in list",
            lists: safeLists.map(l => l.id === 3 ? { ...l, optin: "double" } : l),
            match: /optin="single"/,
        },
        {
            label: "public holding list 7",
            lists: safeLists.map(l => l.id === 7 ? { ...l, type: "public" } : l),
            match: /type="private"/,
        },
        {
            label: "running campaign on migration list",
            campaigns: [{ id: 2, name: "Live", status: "running", lists: [4] }],
            match: /active\/scheduled campaign/,
        },
        {
            label: "enabled SMTP server",
            settings: { "app.send_optin_confirmation": false, smtp: [{ enabled: true }], messengers: [] },
            match: /SMTP server\(s\) remain enabled/,
        },
        {
            label: "send_optin_confirmation enabled",
            settings: { "app.send_optin_confirmation": true, smtp: [{ enabled: false }], messengers: [] },
            match: /send_optin_confirmation is enabled/,
        },
    ];

    for (const c of unsafeCases) {
        const unsafeClient = new ListmonkClient(config, async (input) => {
            const url = String(input);
            if (url.includes("/api/lists")) return json({ data: { results: c.lists || safeLists, total: 5 } });
            if (url.includes("/api/campaigns")) return json({ data: { results: c.campaigns || [], total: (c.campaigns || []).length } });
            return json({ data: c.settings || { "app.send_optin_confirmation": false, smtp: [{ enabled: false }], messengers: [] } });
        });
        await assert.rejects(() => assertZeroEmailMigrationSafety(unsafeClient), c.match, c.label);
    }
});

test("consent-safe multi-list preservation retains [3,6] for consented 21+24, [6,7] for unconsented 7+21, and [5] only for suppressed", async () => {
    const { candidates, report } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [
            { email: "consented-21-24@example.test", listIds: [21, 24], marketingConsent: true },
            { email: "unconsented-7-21@example.test", listIds: [7, 21], marketingConsent: false },
            { email: "suppressed-7-21-24@example.test", listIds: [7, 8, 21, 24], marketingConsent: true },
        ],
    }), "2".repeat(64));

    const consented2124 = candidates.find(c => c.email === "consented-21-24@example.test")!;
    assert.equal(consented2124.classification, "newsletter_only");
    assert.deepEqual(consented2124.targetLists, [3, 6]);

    const unconsented721 = candidates.find(c => c.email === "unconsented-7-21@example.test")!;
    assert.equal(unconsented721.classification, "partial");
    assert.deepEqual(unconsented721.targetLists, [6, 7]);

    const suppressedMulti = candidates.find(c => c.email === "suppressed-7-21-24@example.test")!;
    assert.equal(suppressedMulti.classification, "suppressed");
    assert.deepEqual(suppressedMulti.targetLists, [5]);

    assert.equal(report.listReconciliation.destinationLists.list3Newsletter, 1);
    assert.equal(report.listReconciliation.destinationLists.list5Suppressed, 1);
    assert.equal(report.listReconciliation.destinationLists.list6Partial, 2);
    assert.equal(report.listReconciliation.destinationLists.list7Holding, 1);
    assert.equal(report.listReconciliation.destinationLists.multiListContacts, 2);
    assert.deepEqual(report.listReconciliation.overlapCounts, { "[3,6]": 1, "[6,7]": 1, "[5]": 1 });

    const requests: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const client = new ListmonkClient(config, async (input, init) => {
        const req = new Request(input, init);
        const body = req.method === "POST" || req.method === "PUT" ? await req.json() as Record<string, unknown> : null;
        requests.push({ method: req.method, url: req.url, body });
        if (req.method === "GET") return json({ data: { results: [] } });
        return json({ data: { id: 301, email: "created@example.test", status: "enabled", lists: [3, 6] } }, 201);
    });

    await applyBrevoListmonkMigrationPlan(candidates, client);
    const posts = requests.filter(r => r.method === "POST");
    assert.equal(posts.length, 3);
    assert.deepEqual(posts[0].body?.lists, [3, 6]);
    assert.equal((posts[0].body?.attribs as Record<string, unknown>).marketing_eligible, true);
    assert.deepEqual((posts[0].body?.attribs as Record<string, unknown>).brevo_source_lists, [21, 24]);

    assert.deepEqual(posts[1].body?.lists, [6, 7]);
    assert.equal((posts[1].body?.attribs as Record<string, unknown>).marketing_eligible, false);
    assert.deepEqual((posts[1].body?.attribs as Record<string, unknown>).brevo_source_lists, [7, 21]);

    assert.deepEqual(posts[2].body?.lists, [5]);
    assert.equal(posts[2].body?.status, "blocklisted");
    assert.equal((posts[2].body?.attribs as Record<string, unknown>).marketing_eligible, false);
});

test("source-list reconciliation counts [3,6], [3,6,7], and [3,4,6] together in List 3 + List 6 overlap and records explanatory notes", () => {
    const { report } = buildBrevoListmonkMigrationPlan(fixture({
        brevoContacts: [
            { email: "a@example.test", listIds: [21, 24], marketingConsent: true },
            { email: "b@example.test", listIds: [7, 21, 24], marketingConsent: true },
            { email: "c@example.test", listIds: [7, 21, 24], marketingConsent: true },
            { email: "suppressed@example.test", listIds: [7, 8, 21, 24], marketingConsent: true },
        ],
        canonicalProfiles: [
            {
                email: "c@example.test",
                onboarding_completed: true,
                verification_status: "verified",
                content_digest_opted_out: false,
                preferred_frequency: "Daily x1",
                preferred_formats: ["News Briefing"],
                marketingConsent: true,
            },
        ],
    }), "3".repeat(64));

    assert.deepEqual(report.listReconciliation.overlapCounts, {
        "[3,6]": 1,
        "[3,6,7]": 1,
        "[3,4,6]": 1,
        "[5]": 1,
    });
    assert.deepEqual(report.listReconciliation.list3AndList6Overlap, {
        totalContacts: 3,
        targetListCombinations: {
            "[3,6]": 1,
            "[3,6,7]": 1,
            "[3,4,6]": 1,
        },
        allInBrevoLists21And24: true,
        allVerifiedMarketingConsent: true,
        brevoList21And24OverlapTotal: 4,
        brevoList21And24SuppressedToList5: 1,
    });

    const combo72124 = report.listReconciliation.brevoSourceCombinationMemberships.find(
        entry => JSON.stringify(entry.brevoLists) === "[7,21,24]"
    );
    assert.deepEqual(combo72124, {
        brevoLists: [7, 21, 24],
        validContacts: 2,
        verifiedConsentContacts: 2,
        suppressedContacts: 0,
        plannedList3: 2,
        plannedList4: 1,
        plannedList5: 0,
        plannedList6: 2,
        plannedList7: 1,
        targetListCombinations: { "[3,6,7]": 1, "[3,4,6]": 1 },
    });

    assert.match(report.listReconciliation.explanatoryNotes[0], /List 3 \+ List 6 overlap totals 3 contacts/);
    assert.match(report.listReconciliation.explanatoryNotes[1], /all 3 originate from Brevo Lists 21 \+ 24 \(true\)/);
    assert.match(report.listReconciliation.explanatoryNotes[2], /Brevo Lists 21 \+ 24 source overlap totals 4 contacts/);
    assert.equal(JSON.stringify(report).includes("@example.test"), false);
});
