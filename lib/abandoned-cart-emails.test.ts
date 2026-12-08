import assert from "node:assert/strict";
import test from "node:test";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.BREVO_API_KEY;
const originalEmailProvider = process.env.EMAIL_PROVIDER;

test.afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalApiKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalApiKey;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
});

test("abandoned-cart drip remains a single direct Brevo send when transactional delivery uses SES", async () => {
    process.env.BREVO_API_KEY = "test-key";
    process.env.EMAIL_PROVIDER = "ses";
    const requests: Request[] = [];
    globalThis.fetch = async (input, init) => {
        requests.push(new Request(input, init));
        return new Response(JSON.stringify({ messageId: "drip-1" }), { status: 201 });
    };

    const { sendDripEmail } = await import("./abandoned-cart-emails");
    await sendDripEmail({
        to: "reader@example.test",
        name: "Reader",
        magicLink: "https://example.test/magic",
        declineLink: "https://example.test/decline",
        step: 1,
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://api.brevo.com/v3/smtp/email");
    const payload = await requests[0].json();
    assert.equal(payload.subject, "Your ENERGClub access is ready");
    assert.deepEqual(payload.to, [{ email: "reader@example.test", name: "Reader" }]);
    assert.match(payload.htmlContent, /https:\/\/example\.test\/magic/);
    assert.match(payload.htmlContent, /https:\/\/example\.test\/decline/);
});
