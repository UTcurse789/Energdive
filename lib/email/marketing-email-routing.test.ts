import assert from "node:assert/strict";
import test from "node:test";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.BREVO_API_KEY;
const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalMarketingProvider = process.env.MARKETING_EMAIL_PROVIDER;
const originalListmonkUrl = process.env.LISTMONK_BASE_URL;
const originalListmonkUser = process.env.LISTMONK_API_USERNAME;
const originalListmonkToken = process.env.LISTMONK_API_TOKEN;
const originalListmonkTxTemplate = process.env.LISTMONK_TX_TEMPLATE_ID;

function restoreEnvironment() {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalApiKey;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
    if (originalMarketingProvider === undefined) delete process.env.MARKETING_EMAIL_PROVIDER;
    else process.env.MARKETING_EMAIL_PROVIDER = originalMarketingProvider;
    if (originalListmonkUrl === undefined) delete process.env.LISTMONK_BASE_URL;
    else process.env.LISTMONK_BASE_URL = originalListmonkUrl;
    if (originalListmonkUser === undefined) delete process.env.LISTMONK_API_USERNAME;
    else process.env.LISTMONK_API_USERNAME = originalListmonkUser;
    if (originalListmonkToken === undefined) delete process.env.LISTMONK_API_TOKEN;
    else process.env.LISTMONK_API_TOKEN = originalListmonkToken;
    if (originalListmonkTxTemplate === undefined) delete process.env.LISTMONK_TX_TEMPLATE_ID;
    else process.env.LISTMONK_TX_TEMPLATE_ID = originalListmonkTxTemplate;
}

test.afterEach(restoreEnvironment);

test("newsletter acknowledgement routes exclusively through Listmonk even when transactional uses SES and Brevo key is absent", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    delete process.env.MARKETING_EMAIL_PROVIDER;
    delete process.env.BREVO_API_KEY;
    process.env.LISTMONK_BASE_URL = "https://listmonk.example.test";
    process.env.LISTMONK_API_USERNAME = "test-user";
    process.env.LISTMONK_API_TOKEN = "test-token";
    process.env.LISTMONK_TX_TEMPLATE_ID = "9";

    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(JSON.stringify({ data: { message_id: "listmonk-msg-1" } }), { status: 200 });
    };

    const { sendNewsletterSubscriptionThanksEmail } = await import("../email");
    await sendNewsletterSubscriptionThanksEmail("reader@example.test");

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://listmonk.example.test/api/tx");
    assert.match(requests[0].headers.get("authorization") || "", /^Basic /);
    const payload = await requests[0].json() as Record<string, unknown>;
    assert.equal(payload.template_id, 9);
    assert.equal(payload.subscriber_email, "reader@example.test");
    assert.equal(payload.subject, "Thanks for subscribing to ENERGDIVE Daily Briefing");
    assert.equal(payload.content_type, "html");
    assert.match(String(payload.from_email), /insights@updates\.energdive\.com|ENERGDIVE Intelligence/);
    assert.match(String((payload.data as Record<string, unknown>).htmlContent), /Thanks for subscribing!/);
    assert.ok(!requests.some((req) => req.url.includes("brevo.com")));
});

test("sendMarketingCampaign creates and starts a Listmonk campaign without calling Brevo", async () => {
    delete process.env.BREVO_API_KEY;
    delete process.env.MARKETING_EMAIL_PROVIDER;
    process.env.LISTMONK_BASE_URL = "https://listmonk.example.test";
    process.env.LISTMONK_API_USERNAME = "test-user";
    process.env.LISTMONK_API_TOKEN = "test-token";

    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        const req = new Request(input, init);
        requests.push(req);
        if (req.url.endsWith("/api/campaigns")) {
            return new Response(JSON.stringify({ data: { id: 55, name: "Promo", status: "draft", lists: [3] } }), { status: 200 });
        }
        if (req.url.endsWith("/api/campaigns/55/status")) {
            return new Response(JSON.stringify({ data: { id: 55, name: "Promo", status: "running", lists: [3] } }), { status: 200 });
        }
        throw new Error(`Unexpected request: ${req.url}`);
    };

    const { sendMarketingCampaign } = await import("../email");
    const result = await sendMarketingCampaign({
        name: "Promo",
        subject: "Special Report",
        lists: [3],
        htmlContent: "<h1>Report</h1>",
        tags: ["promo"],
    });

    assert.equal(result.provider, "listmonk");
    assert.equal(result.campaignId, 55);
    assert.equal(result.status, "running");
    assert.deepEqual(requests.map((r) => new URL(r.url).pathname), ["/api/campaigns", "/api/campaigns/55/status"]);
    assert.deepEqual(requests.map((r) => r.method), ["POST", "PUT"]);
});
