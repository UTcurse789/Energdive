import "dotenv/config";
import {
    getListmonkConfig,
    ListmonkApiError,
    ListmonkClient,
    syncNewsletterSubscriberToListmonk,
    type ListmonkSubscriber,
} from "../lib/listmonk";

/**
 * One-time local harness for the existing Listmonk newsletter sync path.
 *
 * It has no Energdive database or API-route dependency. It may update only
 * the pre-existing, Energdive-owned subscriber below after strict preflight
 * checks have confirmed the expected Listmonk identity and list membership.
 */
const TEST_EMAIL = "sankalp@itenmedia.in";
const EXPECTED_SUBSCRIBER_ID = 3;
const NEWSLETTER_LIST_ID = 3;

function abort(reason: string): never {
    console.error(`[LOCAL-LISTMONK-TEST] Aborted: ${reason}`);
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

function assertExpectedNewsletterSubscriber(subscriber: ListmonkSubscriber | null): asserts subscriber is ListmonkSubscriber {
    if (!subscriber) abort("test subscriber was not found");
    if (subscriber.id !== EXPECTED_SUBSCRIBER_ID) abort("found subscriber ID does not match the approved test identity");
    if (subscriber.attribs?.sync_owner !== "energdive") abort("subscriber is not explicitly Energdive-owned");
    if (subscriber.attribs?.subscriber_kind !== "newsletter_only") abort("subscriber is not newsletter-only");
    if (!subscriber.lists?.includes(NEWSLETTER_LIST_ID)) abort("subscriber is not in the approved newsletter list");
}

async function main() {
    if (process.env.ALLOW_REAL_LISTMONK_TEST !== "true") {
        abort('ALLOW_REAL_LISTMONK_TEST must equal "true"');
    }

    if (TEST_EMAIL !== "sankalp@itenmedia.in" || EXPECTED_SUBSCRIBER_ID !== 3 || NEWSLETTER_LIST_ID !== 3) {
        abort("hard-coded test identity guard failed");
    }

    const config = getListmonkConfig();
    if (config.newsletterListId !== NEWSLETTER_LIST_ID) {
        abort("LISTMONK_NEWSLETTER_LIST_ID must equal 3 for this isolated test");
    }

    const client = new ListmonkClient(config);
    const before = await client.findByEmail(TEST_EMAIL);
    assertExpectedNewsletterSubscriber(before);

    console.log("[LOCAL-LISTMONK-TEST] Preflight passed.", {
        subscriberId: before.id,
        status: before.status,
        lists: before.lists,
        attributes: relevantAttributes(before),
    });

    // Calls the production integration exactly once with a synthetic
    // newsletter-only fixture. No route, DB client, email sender, campaign,
    // or other external provider is imported or invoked.
    const result = await syncNewsletterSubscriberToListmonk({
        email: TEST_EMAIL,
        frequency: "Daily x1",
        preferences: ["News Briefing"],
        communities: [],
        subCommunities: [],
        source: "website",
    });

    if (result !== "updated") {
        abort(`expected an update of the existing subscriber, received "${result}"`);
    }

    const after = await client.findByEmail(TEST_EMAIL);
    assertExpectedNewsletterSubscriber(after);

    console.log("[LOCAL-LISTMONK-TEST] Completed without creating a subscriber.", {
        syncResult: result,
        subscriberId: after.id,
        status: after.status,
        lists: after.lists,
        attributes: relevantAttributes(after),
    });
}

main().catch((error: unknown) => {
    if (error instanceof ListmonkApiError) {
        console.error("[LOCAL-LISTMONK-TEST] Listmonk operation failed.", {
            name: error.name,
            httpStatus: error.httpStatus,
            method: error.method,
            endpointCategory: error.endpointCategory,
            message: error.message,
        });
    } else {
        console.error("[LOCAL-LISTMONK-TEST] Test failed.", {
            name: error instanceof Error ? error.name : "UnknownError",
            message: error instanceof Error ? error.message : "Unknown error",
        });
    }
    process.exitCode = 1;
});
