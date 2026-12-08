import "dotenv/config";
import {
    blocklistListmonkSubscriber,
    getListmonkConfig,
    ListmonkApiError,
    ListmonkClient,
    normalizeListmonkEmail,
    syncNewsletterSubscriberToListmonk,
    syncRegisteredUserToListmonk,
    type ListmonkSubscriber,
} from "../lib/listmonk";

/**
 * One-time, controlled live harness for Listmonk unsubscribe suppression.
 *
 * It never imports an Energdive route or database client. It may create and
 * mutate only the disposable Listmonk subscriber below, and only when the
 * explicit environment guard is enabled. It intentionally leaves the final
 * record in Listmonk for manual inspection and cleanup.
 */
const TEST_EMAIL = "listmonk-suppression-test@example.com";
const PROTECTED_EMAIL = "sankalp@itenmedia.in";
const PROTECTED_SUBSCRIBER_ID = 3;
const NEWSLETTER_LIST_ID = 3;
const REGISTERED_LIST_ID = 4;
const UNSUBSCRIBERS_LIST_ID = 5;

function abort(reason: string): never {
    console.error(`[LOCAL-LISTMONK-SUPPRESSION-TEST] Aborted: ${reason}`);
    process.exit(1);
}

function pass(assertion: string) {
    console.log(`[LOCAL-LISTMONK-SUPPRESSION-TEST] PASS: ${assertion}`);
}

function assertInitialSubscriber(subscriber: ListmonkSubscriber | null): asserts subscriber is ListmonkSubscriber {
    if (!subscriber) abort("created test subscriber could not be fetched");
    if (subscriber.id === PROTECTED_SUBSCRIBER_ID) abort("protected Listmonk subscriber ID 3 must never be used");
    if (normalizeListmonkEmail(subscriber.email) !== TEST_EMAIL) abort("created subscriber email did not match the controlled test identity");
    if (subscriber.status !== "enabled") abort("new test subscriber is not enabled");
    if ((subscriber.lists || []).length !== 0) abort("new test subscriber unexpectedly has a list membership");
    if (subscriber.attribs?.sync_owner !== "energdive") abort("new test subscriber is missing the Energdive ownership marker");
    if (subscriber.attribs?.test_record !== true) abort("new test subscriber is missing its test marker");
}

function assertSuppressedSubscriber(subscriber: ListmonkSubscriber | null): asserts subscriber is ListmonkSubscriber {
    if (!subscriber) abort("test subscriber could not be fetched after unsubscribe sync");
    if (subscriber.id === PROTECTED_SUBSCRIBER_ID) abort("protected Listmonk subscriber ID 3 must never be used");
    if (subscriber.status?.toLowerCase() !== "blocklisted") abort("subscriber is not blocklisted");
    if (!subscriber.lists?.includes(UNSUBSCRIBERS_LIST_ID)) abort("subscriber is missing List ID 5");
    if (subscriber.lists.includes(NEWSLETTER_LIST_ID) || subscriber.lists.includes(REGISTERED_LIST_ID)) {
        abort("subscriber was added to a normal marketing audience");
    }
    if (subscriber.attribs?.sync_owner !== "energdive") abort("unsubscribe sync changed the ownership marker");
    if (subscriber.attribs?.subscriber_kind !== "newsletter_only") abort("unsubscribe sync changed subscriber kind");
    if (subscriber.attribs?.source !== "controlled_suppression_test" || subscriber.attribs?.test_record !== true) {
        abort("unsubscribe sync did not preserve controlled test attributes");
    }
}

function reportFinalState(subscriber: ListmonkSubscriber) {
    console.log("[LOCAL-LISTMONK-SUPPRESSION-TEST] Final state retained for manual cleanup.", {
        subscriberId: subscriber.id,
        status: subscriber.status,
        lists: subscriber.lists,
        attributes: {
            sync_owner: subscriber.attribs?.sync_owner,
            subscriber_kind: subscriber.attribs?.subscriber_kind,
            source: subscriber.attribs?.source,
            test_record: subscriber.attribs?.test_record,
        },
    });
}

async function main() {
    if (process.env.ALLOW_REAL_LISTMONK_TEST !== "true") abort('ALLOW_REAL_LISTMONK_TEST must equal "true"');
    if (TEST_EMAIL !== "listmonk-suppression-test@example.com" || normalizeListmonkEmail(TEST_EMAIL) === normalizeListmonkEmail(PROTECTED_EMAIL) || PROTECTED_SUBSCRIBER_ID !== 3) {
        abort("hard-coded test identity protection failed");
    }

    const config = getListmonkConfig();
    if (config.newsletterListId !== NEWSLETTER_LIST_ID || config.registeredListId !== REGISTERED_LIST_ID || config.unsubscribersListId !== UNSUBSCRIBERS_LIST_ID) {
        abort("configured Listmonk list IDs do not match this isolated test");
    }

    const client = new ListmonkClient(config);
    if (await client.findByEmail(TEST_EMAIL)) abort("the disposable test address already exists; it will not be reused or overwritten");
    pass("preflight confirmed the disposable address is absent");

    const creation = await client.createIfAbsent({
        email: TEST_EMAIL,
        name: "ENERGDIVE Controlled Suppression Test",
        status: "enabled",
        lists: [],
        attribs: {
            sync_owner: "energdive",
            subscriber_kind: "newsletter_only",
            source: "controlled_suppression_test",
            test_record: true,
        },
    });
    if (creation.action !== "created") abort("the disposable address appeared during creation; it was not overwritten");
    pass("created exactly one disposable subscriber without normal audience memberships");

    const before = await client.findByEmail(TEST_EMAIL);
    assertInitialSubscriber(before);
    pass("new subscriber is enabled, Energdive-owned, test-marked, and has no lists");

    const unsubscribeResult = await blocklistListmonkSubscriber(TEST_EMAIL);
    if (unsubscribeResult !== "blocklisted") abort(`expected blocklisted result, received "${unsubscribeResult}"`);
    pass("existing unsubscribe integration completed");

    const suppressed = await client.findByEmail(TEST_EMAIL);
    assertSuppressedSubscriber(suppressed);
    pass("subscriber is blocklisted, present in List ID 5, and absent from Lists 3 and 4");

    const newsletterResult = await syncNewsletterSubscriberToListmonk({
        email: TEST_EMAIL,
        frequency: "Daily x1",
        preferences: ["News Briefing"],
        source: "controlled_suppression_test",
    });
    if (newsletterResult !== "skipped_blocklisted") abort(`newsletter sync returned "${newsletterResult}" instead of skipped_blocklisted`);
    pass("newsletter sync did not reactivate the blocklisted subscriber");

    const registeredResult = await syncRegisteredUserToListmonk({
        email: TEST_EMAIL,
        first_name: "Controlled",
        last_name: "Suppression Test",
        onboarding_completed: true,
        verification_status: "verified",
        content_digest_opted_out: false,
        preferred_frequency: "Weekly x1",
        preferred_formats: ["News Briefing"],
        source: "controlled_suppression_test",
    });
    if (registeredResult !== "skipped_blocklisted") abort(`registered sync returned "${registeredResult}" instead of skipped_blocklisted`);
    pass("registered-user sync did not reactivate the blocklisted subscriber");

    const finalSubscriber = await client.findByEmail(TEST_EMAIL);
    assertSuppressedSubscriber(finalSubscriber);
    pass("final subscriber remains blocklisted, in List ID 5, and outside normal audiences");
    reportFinalState(finalSubscriber);
}

main().catch((error: unknown) => {
    if (error instanceof ListmonkApiError) {
        console.error("[LOCAL-LISTMONK-SUPPRESSION-TEST] Listmonk operation failed.", {
            name: error.name,
            httpStatus: error.httpStatus,
            method: error.method,
            endpointCategory: error.endpointCategory,
            message: error.message,
        });
    } else {
        console.error("[LOCAL-LISTMONK-SUPPRESSION-TEST] Test failed.", {
            name: error instanceof Error ? error.name : "UnknownError",
            message: error instanceof Error ? error.message : "Unknown error",
        });
    }
    process.exitCode = 1;
});
