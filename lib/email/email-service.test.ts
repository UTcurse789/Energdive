import assert from "node:assert/strict";
import test from "node:test";
import { EmailService, emailService } from "./email-service";
import { BrevoEmailProvider } from "./providers/brevo";
import { SesEmailProvider } from "./providers/ses";
import { EmailProviderError } from "./types";

const originalFetch = globalThis.fetch;
const originalApiKey = process.env.BREVO_API_KEY;
const originalFromEmail = process.env.FROM_EMAIL;
const originalFromName = process.env.FROM_NAME;
const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalConsoleWarn = console.warn;

function restoreEnvironment() {
    if (originalApiKey === undefined) delete process.env.BREVO_API_KEY;
    else process.env.BREVO_API_KEY = originalApiKey;
    if (originalFromEmail === undefined) delete process.env.FROM_EMAIL;
    else process.env.FROM_EMAIL = originalFromEmail;
    if (originalFromName === undefined) delete process.env.FROM_NAME;
    else process.env.FROM_NAME = originalFromName;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
}

test.afterEach(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalConsoleWarn;
    restoreEnvironment();
});

test("sends HTML, multiple recipients, attachments, tags, and sender fallback", async () => {
    process.env.BREVO_API_KEY = "test-key";
    delete process.env.FROM_EMAIL;
    delete process.env.FROM_NAME;
    let request: Request | undefined;
    globalThis.fetch = async (input, init) => {
        request = new Request(input, init);
        return new Response(JSON.stringify({ messageId: "message-123" }), { status: 201 });
    };

    const result = await emailService.send({
        to: [{ email: "one@example.test" }, { email: "two@example.test", name: "Two" }],
        subject: "Test subject",
        htmlContent: "<p>Test</p>",
        attachments: [{ name: "test.pdf", content: "cGRm" }],
        tags: ["test", "transactional"],
    });

    assert.equal(result.provider, "brevo");
    assert.equal(result.messageId, "message-123");
    assert.equal(request?.url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(request?.headers.get("api-key"), "test-key");
    const payload = await request?.json();
    assert.deepEqual(payload, {
        sender: { email: "no-reply@info.energdive.com", name: "ENERGDIVE" },
        to: [
            { email: "one@example.test", name: "one@example.test" },
            { email: "two@example.test", name: "Two" },
        ],
        subject: "Test subject",
        htmlContent: "<p>Test</p>",
        attachment: [{ name: "test.pdf", content: "cGRm" }],
        tags: ["test", "transactional"],
    });
});

test("preserves Brevo API errors with definite-rejection metadata", async () => {
    process.env.BREVO_API_KEY = "test-key";
    globalThis.fetch = async () => new Response("provider failure", { status: 429 });

    await assert.rejects(
        emailService.send({ to: [{ email: "one@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        (error: unknown) => error instanceof EmailProviderError
            && error.message === "Brevo API 429: provider failure"
            && error.provider === "brevo"
            && error.code === "http_429"
            && error.httpStatus === 429
            && error.deliveryCertainty === "not-accepted"
    );
});

test("classifies Brevo 4xx and 429 as definite rejection but 5xx as unknown", async () => {
    process.env.BREVO_API_KEY = "test-key";
    for (const [status, certainty] of [[400, "not-accepted"], [429, "not-accepted"], [500, "unknown"]] as const) {
        globalThis.fetch = async () => new Response("provider failure", { status });
        await assert.rejects(
            emailService.send({ to: [{ email: "one@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
            (error: unknown) => error instanceof EmailProviderError
                && error.message === `Brevo API ${status}: provider failure`
                && error.httpStatus === status
                && error.deliveryCertainty === certainty
        );
    }
});

test("classifies Brevo transport failure as an unknown outcome without changing its message", async () => {
    process.env.BREVO_API_KEY = "test-key";
    globalThis.fetch = async () => {
        const error = new Error("socket timeout");
        error.name = "TimeoutError";
        throw error;
    };

    await assert.rejects(
        emailService.send({ to: [{ email: "one@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        (error: unknown) => error instanceof EmailProviderError
            && error.message === "socket timeout"
            && error.provider === "brevo"
            && error.code === "TimeoutError"
            && error.httpStatus === undefined
            && error.deliveryCertainty === "unknown"
    );
});

test("fails clearly when no Brevo API key is configured", async () => {
    delete process.env.BREVO_API_KEY;

    await assert.rejects(
        emailService.send({ to: [{ email: "one@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        /BREVO_API_KEY is not configured/
    );
});

test("defaults to Brevo and selects SES only when explicitly configured", () => {
    const service = new EmailService();
    delete process.env.EMAIL_PROVIDER;
    assert.ok(service.getProvider() instanceof BrevoEmailProvider);
    process.env.EMAIL_PROVIDER = "invalid";
    assert.ok(service.getProvider() instanceof BrevoEmailProvider);
    process.env.EMAIL_PROVIDER = "ses";
    assert.ok(service.getProvider() instanceof SesEmailProvider);
});

test("logs an invalid provider value before safely falling back to Brevo", () => {
    const warnings: unknown[][] = [];
    console.warn = (...args: unknown[]) => { warnings.push(args); };
    const service = new EmailService();
    process.env.EMAIL_PROVIDER = "not-a-provider";

    assert.ok(service.getProvider() instanceof BrevoEmailProvider);
    assert.deepEqual(warnings, [["[EMAIL] Unsupported EMAIL_PROVIDER \"not-a-provider\"; defaulting to Brevo."]]);
});

test("allows SES selection without a Brevo API key", async () => {
    const sent: unknown[] = [];
    const service = new EmailService(
        { send: async () => { throw new Error("Brevo should not be selected"); } },
        { send: async (message) => { sent.push(message); return { provider: "ses", messageId: "ses-1", raw: {} }; } }
    );
    delete process.env.BREVO_API_KEY;
    process.env.EMAIL_PROVIDER = "ses";

    const result = await service.send({ to: [{ email: "one@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" });
    assert.equal(result.provider, "ses");
    assert.equal(sent.length, 1);
});

test("pins hosted Brevo templates to Brevo when SES is globally selected", async () => {
    process.env.BREVO_API_KEY = "test-key";
    process.env.EMAIL_PROVIDER = "ses";
    let request: Request | undefined;
    globalThis.fetch = async (input, init) => {
        request = new Request(input, init);
        return new Response(JSON.stringify({ messageId: "template-1" }), { status: 201 });
    };

    const { sendBrevoTemplateEmail } = await import("../brevo-template-email");
    const result = await sendBrevoTemplateEmail({
        to: [{ email: "recipient@example.test" }],
        templateId: 35,
        params: { member: "Test" },
        tags: ["resource-download"],
    });

    assert.equal(result.messageId, "template-1");
    assert.equal(request?.url, "https://api.brevo.com/v3/smtp/email");
    assert.deepEqual(await request?.json(), {
        sender: { email: "no-reply@info.energdive.com", name: "ENERGDIVE" },
        to: [{ email: "recipient@example.test" }],
        templateId: 35,
        params: { member: "Test" },
        tags: ["resource-download"],
    });
});
