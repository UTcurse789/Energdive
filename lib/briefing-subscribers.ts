import { query } from "./db";
import { normalizeBriefingFirstName } from "./daily-briefing-rules";
import {
    getListmonkConfig,
    isListmonkSubscriberSuppressed,
    isSubscriberOnList,
    ListmonkClient,
    normalizeListmonkEmail,
    type ListmonkConfig,
    type ListmonkSubscriber,
} from "./listmonk";

export interface BriefingSubscriber {
    id: number;
    email: string;
    first_name: string | null;
    preferred_frequency: string | null;
    last_content_digest_sent_at: string | null;
    source: "user" | "letterbox" | "listmonk";
}

export function subscriberFrequency(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) return "unsupported";
    // The subscribe form stores values such as "Daily x1" and "Weekly x1".
    return /^(daily|weekly)(?:\s|$)/i.exec(value.trim())?.[1].toLowerCase() || "unsupported";
}

function isUnsubscribedFromAllMarketingLists(subscriber: ListmonkSubscriber, config: ListmonkConfig): boolean {
    if (!Array.isArray(subscriber.listMemberships) || subscriber.listMemberships.length === 0) {
        return false;
    }
    const marketingMemberships = subscriber.listMemberships.filter(
        (entry) => entry.id === config.newsletterListId || entry.id === config.registeredListId
    );
    return (
        marketingMemberships.length > 0 &&
        marketingMemberships.every((entry) => entry.subscriptionStatus?.trim().toLowerCase() === "unsubscribed")
    );
}

function fromListmonk(subscriber: ListmonkSubscriber, config: ListmonkConfig): BriefingSubscriber[] {
    const email = normalizeListmonkEmail(subscriber.email || "");
    if (!email || email.endsWith("@phone.energdive.com")) return [];
    if (isListmonkSubscriberSuppressed(subscriber, config)) return [];
    if (isUnsubscribedFromAllMarketingLists(subscriber, config)) return [];

    // Only List 3 (Newsletter subscribers) and List 4 (Registered users) are
    // eligible marketing audiences. List 6 (partial) and List 7 (holding) are
    // never treated as marketing audiences unless the subscriber also holds
    // verified List 3 or List 4 membership.
    const onNewsletterList = isSubscriberOnList(subscriber, config.newsletterListId);
    const onRegisteredList = isSubscriberOnList(subscriber, config.registeredListId);
    if (!onNewsletterList && !onRegisteredList) return [];
    if (!onNewsletterList && subscriber.attribs?.subscriber_kind === "partial") return [];
    if (subscriber.attribs?.marketing_eligible === false) return [];

    const rawFirstName = subscriber.attribs?.first_name ?? subscriber.attribs?.FIRSTNAME ?? subscriber.name ?? null;
    const rawFrequency = subscriber.attribs?.preferred_frequency ?? subscriber.attribs?.FREQUENCY;

    return [{
        id: 0,
        email,
        first_name: normalizeBriefingFirstName(typeof rawFirstName === "string" ? rawFirstName : null),
        preferred_frequency: subscriberFrequency(rawFrequency),
        last_content_digest_sent_at: null,
        source: "listmonk",
    }];
}

async function localSubscribers(email?: string): Promise<BriefingSubscriber[]> {
    const result = await query<BriefingSubscriber>(`SELECT * FROM (
        SELECT id, LOWER(email) AS email, first_name, preferred_frequency, last_content_digest_sent_at, 'user' AS source
        FROM users WHERE onboarding_completed = true AND verification_status = 'verified'
            AND COALESCE(content_digest_opted_out, false) = false
            AND preferred_frequency IS NOT NULL AND COALESCE(array_length(preferred_formats, 1), 0) > 0
        UNION ALL
        SELECT -id AS id, LOWER(email) AS email, NULL AS first_name, preferred_frequency, last_content_digest_sent_at, 'letterbox' AS source
        FROM subscribe_letterbox WHERE COALESCE(content_digest_opted_out, false) = false
        ) AS combined WHERE email IS NOT NULL AND email NOT LIKE '%@phone.energdive.com'
            AND ($1::text IS NULL OR email = $1)`, [email || null]);
    return result.rows;
}

async function suppressedEmails(email?: string): Promise<Set<string>> {
    const result = await query<{ email: string }>(`SELECT DISTINCT LOWER(email) AS email FROM (
        SELECT email FROM users WHERE content_digest_opted_out = true
        UNION ALL SELECT email FROM subscribe_letterbox WHERE content_digest_opted_out = true
        ) AS suppressed WHERE ($1::text IS NULL OR LOWER(email) = $1)`, [email || null]);
    return new Set(result.rows.map(row => row.email));
}

function priority(row: BriefingSubscriber) {
    return row.source === "user" ? 3 : row.source === "letterbox" ? row.preferred_frequency ? 2 : 0 : 1;
}

export function dedupeSubscribers(rows: BriefingSubscriber[]): BriefingSubscriber[] {
    const byEmail = new Map<string, BriefingSubscriber>();
    for (const row of rows) {
        const email = row.email.trim().toLowerCase();
        const existing = byEmail.get(email);
        const firstName = normalizeBriefingFirstName(row.first_name);
        if (!existing || priority(row) > priority(existing) || priority(row) === priority(existing) && Math.abs(row.id) > Math.abs(existing.id)) {
            byEmail.set(email, { ...row, email, first_name: firstName || existing?.first_name || null });
        } else if (!existing.first_name && firstName) {
            existing.first_name = firstName;
        }
    }
    return [...byEmail.values()];
}

async function hydrateLastSent(rows: BriefingSubscriber[]) {
    if (!rows.length) return;
    const result = await query<{ email: string; last_sent_at: string }>(`SELECT LOWER(email) AS email, MAX(sent_at) AS last_sent_at
        FROM content_digest_logs WHERE LOWER(email) = ANY($1::text[]) AND status IN ('sent','preview') GROUP BY LOWER(email)`, [rows.map(row => row.email)]);
    for (const row of rows) {
        const sentAt = result.rows.find(log => log.email === row.email)?.last_sent_at;
        if (sentAt && (!row.last_content_digest_sent_at || new Date(sentAt) > new Date(row.last_content_digest_sent_at))) row.last_content_digest_sent_at = sentAt;
    }
}

export async function discoverBriefingSubscribers(email?: string): Promise<BriefingSubscriber[]> {
    if (email) {
        const current = await currentBriefingSubscriber(email);
        return current ? [current] : [];
    }
    const config = getListmonkConfig();
    const client = new ListmonkClient(config);

    const [local, blocked, audienceSubscribers, unsubscribedListSubscribers] = await Promise.all([
        localSubscribers(),
        suppressedEmails(),
        client.getAllSubscribers({ listIds: [config.newsletterListId, config.registeredListId] }),
        client.getAllSubscribers({ listIds: [config.unsubscribersListId] }),
    ]);

    for (const subscriber of unsubscribedListSubscribers) {
        const normalized = normalizeListmonkEmail(subscriber.email || "");
        if (normalized) blocked.add(normalized);
    }
    for (const subscriber of audienceSubscribers) {
        const normalized = normalizeListmonkEmail(subscriber.email || "");
        if (normalized && (isListmonkSubscriberSuppressed(subscriber, config) || isUnsubscribedFromAllMarketingLists(subscriber, config))) {
            blocked.add(normalized);
        }
    }

    const rows = dedupeSubscribers([
        ...local,
        ...audienceSubscribers.flatMap(subscriber => fromListmonk(subscriber, config)),
    ]).filter(row => !blocked.has(row.email));
    await hydrateLastSent(rows);
    return rows;
}

/** Fresh local preferences AND Listmonk suppression are checked for every dispatch. */
export async function currentBriefingSubscriber(email: string): Promise<BriefingSubscriber | null> {
    email = normalizeListmonkEmail(email);
    const config = getListmonkConfig();
    const client = new ListmonkClient(config);

    const [local, blocked, listmonkSubscriber] = await Promise.all([
        localSubscribers(email),
        suppressedEmails(email),
        client.findByEmail(email),
    ]);
    if (blocked.has(email)) return null;
    if (
        listmonkSubscriber &&
        (isListmonkSubscriberSuppressed(listmonkSubscriber, config) ||
            isUnsubscribedFromAllMarketingLists(listmonkSubscriber, config))
    ) {
        return null;
    }

    const subscriber = dedupeSubscribers([
        ...local,
        ...(listmonkSubscriber ? fromListmonk(listmonkSubscriber, config) : []),
    ])[0] || null;
    if (subscriber) await hydrateLastSent([subscriber]);
    return subscriber;
}
