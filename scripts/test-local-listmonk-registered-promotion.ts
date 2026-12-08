import "dotenv/config";
import {
    getListmonkConfig,
    ListmonkApiError,
    ListmonkClient,
    syncRegisteredUserToListmonk,
    type ListmonkSubscriber,
} from "../lib/listmonk";

/**
 * One-time local harness for the real registered-user Listmonk sync path.
 * It has no Energdive database, API-route, email, or campaign dependency.
 * It may update only the approved, existing Listmonk test subscriber after
 * strict preflight checks establish its newsletter-only state.
 */
const TEST_EMAIL = "sankalp@itenmedia.in";
const EXPECTED_SUBSCRIBER_ID = 3;
const NEWSLETTER_LIST_ID = 3;
const REGISTERED_LIST_ID = 4;

function abort(reason: string): never {
    console.error(`[LOCAL-LISTMONK-PROMOTION-TEST] Aborted: ${reason}`);
    process.exit(1);
}

function relevantAttributes(subscriber: ListmonkSubscriber): Record<string, unknown> {
    const attributes = subscriber.attribs || {};
    return {
        sync_owner: attributes.sync_owner,
        subscriber_kind: attributes.subscriber_kind,
        registration_completed: attributes.registration_completed,
        verification_status: attributes.verification_status,
        preferred_frequency: attributes.preferred_frequency,
        preferred_formats: attributes.preferred_formats,
    };
}

function assertPreflightSubscriber(subscriber: ListmonkSubscriber | null): asserts subscriber is ListmonkSubscriber {
    if (!subscriber) abort("test subscriber was not found");
    if (subscriber.id !== EXPECTED_SUBSCRIBER_ID) abort("found subscriber ID does not match the approved test identity");
    if (subscriber.status !== "enabled") abort("subscriber status must be enabled before promotion");
    if (subscriber.attribs?.sync_owner !== "energdive") abort("subscriber is not explicitly Energdive-owned");
    if (subscriber.attribs?.subscriber_kind !== "newsletter_only") abort("subscriber is not newsletter-only");
    if (!subscriber.lists?.includes(NEWSLETTER_LIST_ID)) abort("subscriber is not in the approved newsletter list");
    if (subscriber.lists?.includes(REGISTERED_LIST_ID)) abort("subscriber is already in the registered list");
}

function assertPromotedSubscriber(subscriber: ListmonkSubscriber | null, unrelatedListIds: number[]): asserts subscriber is ListmonkSubscriber {
    if (!subscriber) abort("subscriber was not found after promotion");
    if (subscriber.id !== EXPECTED_SUBSCRIBER_ID) abort("promotion did not retain the approved subscriber ID");
    if (subscriber.status !== "enabled") abort("promotion changed subscriber status");
    if (subscriber.attribs?.sync_owner !== "energdive") abort("promotion changed ownership marker");
    if (subscriber.attribs?.subscriber_kind !== "registered") abort("promotion did not set registered subscriber kind");
    if (subscriber.attribs?.registration_completed !== true) abort("promotion did not mark registration complete");
    if (!subscriber.lists?.includes(REGISTERED_LIST_ID)) abort("registered list membership is missing");
    if (subscriber.lists?.includes(NEWSLETTER_LIST_ID)) abort("newsletter-only list membership was not removed");
    if (!unrelatedListIds.every((listId) => subscriber.lists?.includes(listId))) abort("promotion removed an unrelated list membership");
}

async function main() {
    if (process.env.ALLOW_REAL_LISTMONK_TEST !== "true") {
        abort('ALLOW_REAL_LISTMONK_TEST must equal "true"');
    }
    if (TEST_EMAIL !== "sankalp@itenmedia.in" || EXPECTED_SUBSCRIBER_ID !== 3 || NEWSLETTER_LIST_ID !== 3 || REGISTERED_LIST_ID !== 4) {
        abort("hard-coded test identity guard failed");
    }

    const config = getListmonkConfig();
    if (config.newsletterListId !== NEWSLETTER_LIST_ID || config.registeredListId !== REGISTERED_LIST_ID) {
        abort("configured Listmonk list IDs do not match this isolated test");
    }

    const client = new ListmonkClient(config);
    const before = await client.findByEmail(TEST_EMAIL);
    assertPreflightSubscriber(before);
    const unrelatedListIds = (before.lists || []).filter((listId) => listId !== NEWSLETTER_LIST_ID);

    console.log("[LOCAL-LISTMONK-PROMOTION-TEST] Preflight passed.", {
        subscriberId: before.id,
        status: before.status,
        lists: before.lists,
        attributes: relevantAttributes(before),
    });

    // Calls the production registered-user integration exactly once with a
    // synthetic profile satisfying the established eligibility conditions.
    // No database, route, email sender, campaign, or unrelated provider is used.
    const result = await syncRegisteredUserToListmonk({
        email: TEST_EMAIL,
        first_name: "Local",
        last_name: "Promotion Test",
        onboarding_completed: true,
        verification_status: "verified",
        content_digest_opted_out: false,
        preferred_frequency: "Daily x1",
        preferred_formats: ["News Briefing"],
        industries: ["Renewables"],
        sub_industries: ["Solar"],
        communities: ["Solar"],
        sub_communities: ["Solar"],
        membership_id: "LOCAL-LISTMONK-PROMOTION-TEST",
        source: "website",
    });

    if (result !== "updated") {
        abort(`expected an update of the existing subscriber, received "${result}"`);
    }

    const after = await client.findByEmail(TEST_EMAIL);
    assertPromotedSubscriber(after, unrelatedListIds);

    console.log("[LOCAL-LISTMONK-PROMOTION-TEST] Completed without creating a subscriber.", {
        syncResult: result,
        subscriberId: after.id,
        status: after.status,
        lists: after.lists,
        attributes: relevantAttributes(after),
    });
}

main().catch((error: unknown) => {
    if (error instanceof ListmonkApiError) {
        console.error("[LOCAL-LISTMONK-PROMOTION-TEST] Listmonk operation failed.", {
            name: error.name,
            httpStatus: error.httpStatus,
            method: error.method,
            endpointCategory: error.endpointCategory,
            message: error.message,
        });
    } else {
        console.error("[LOCAL-LISTMONK-PROMOTION-TEST] Test failed.", {
            name: error instanceof Error ? error.name : "UnknownError",
            message: error instanceof Error ? error.message : "Unknown error",
        });
    }
    process.exitCode = 1;
});
