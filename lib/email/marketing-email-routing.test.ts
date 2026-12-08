import assert from "node:assert/strict";
import test from "node:test";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.BREVO_API_KEY;
const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalMarketingProvider = process.env.MARKETING_EMAIL_PROVIDER;

function restoreEnvironment() {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalApiKey;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
    if (originalMarketingProvider === undefined) delete process.env.MARKETING_EMAIL_PROVIDER;
    else process.env.MARKETING_EMAIL_PROVIDER = originalMarketingProvider;
}

test.afterEach(restoreEnvironment);

test("newsletter acknowledgement is explicitly delivered through Brevo when transactional delivery uses SES", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    delete process.env.MARKETING_EMAIL_PROVIDER;
    process.env.BREVO_API_KEY = "test-key";
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(JSON.stringify({ messageId: "marketing-1" }), { status: 201 });
    };

    const { sendNewsletterSubscriptionThanksEmail } = await import("../email");
    await sendNewsletterSubscriptionThanksEmail("reader@example.test");

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.brevo.com/v3/smtp/email");
    const payload = await requests[0].json();
    assert.equal(payload.subject, "Thanks for subscribing to ENERGDIVE Daily Briefing");
    assert.deepEqual(payload.to, [{ email: "reader@example.test", name: "reader@example.test" }]);
    assert.deepEqual(payload.tags, ["newsletter-subscription", "daily-briefing"]);
});
