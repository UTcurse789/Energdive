import assert from "node:assert/strict";
import test from "node:test";
import { emailService, EmailProviderError } from "./email/index";
import type { EmailMessage, EmailSendResult } from "./email/types";

const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalSesFromEmail = process.env.SES_FROM_EMAIL;
const originalSesFromName = process.env.SES_FROM_NAME;
const originalFetch = globalThis.fetch;

test.afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
    if (originalSesFromEmail === undefined) delete process.env.SES_FROM_EMAIL;
    else process.env.SES_FROM_EMAIL = originalSesFromEmail;
    if (originalSesFromName === undefined) delete process.env.SES_FROM_NAME;
    else process.env.SES_FROM_NAME = originalSesFromName;
});

test("abandoned-cart drip routes operational emails through SES without calling Brevo", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const originalSend = emailService.send.bind(emailService);
    const sent: EmailMessage[] = [];
    const fetchCalls: string[] = [];

    globalThis.fetch = async (input) => {
        fetchCalls.push(String(input));
        throw new Error("Unexpected direct HTTP call in sendDripEmail");
    };

    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => {
        sent.push(message);
        return { provider: "ses", messageId: "ses-drip-1", raw: {} };
    };

    try {
        const { sendDripEmail } = await import("./abandoned-cart-emails");
        await sendDripEmail({
            to: "reader@example.test",
            name: "Reader",
            magicLink: "https://example.test/magic",
            declineLink: "https://example.test/decline",
            step: 1,
        });
    } finally {
        emailService.send = originalSend;
    }

    assert.equal(fetchCalls.length, 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].subject, "Your ENERGClub access is ready");
    assert.deepEqual(sent[0].to, [{ email: "reader@example.test", name: "Reader" }]);
    assert.match(sent[0].htmlContent || "", /https:\/\/example\.test\/magic/);
    assert.match(sent[0].htmlContent || "", /https:\/\/example\.test\/decline/);
    assert.deepEqual(sent[0].tags, ["onboarding-drip", "drip-step-1"]);
});

test("abandoned-cart drip surfaces SES delivery failures instead of swallowing them", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const originalSend = emailService.send.bind(emailService);
    emailService.send = async () => {
        throw new EmailProviderError("ses", "http_500", "SES unavailable", {
            httpStatus: 500,
            deliveryCertainty: "unknown",
        });
    };

    try {
        const { sendDripEmail } = await import("./abandoned-cart-emails");
        await assert.rejects(
            sendDripEmail({
                to: "reader@example.test",
                name: "Reader",
                magicLink: "https://example.test/magic",
                declineLink: "https://example.test/decline",
                step: 2,
            }),
            /SES unavailable/
        );
    } finally {
        emailService.send = originalSend;
    }
});
