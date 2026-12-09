import assert from "node:assert/strict";
import test from "node:test";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import { EmailProviderError } from "../types";
import { SES_MAX_ATTEMPTS, SesEmailProvider } from "./ses";

const originalRegion = process.env.AWS_REGION;
const originalConfigurationSet = process.env.SES_CONFIGURATION_SET;

function setSesEnvironment() {
    process.env.AWS_REGION = "ap-south-1";
    process.env.SES_CONFIGURATION_SET = "energdive-transactional";
}

function restoreEnvironment() {
    if (originalRegion === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = originalRegion;
    if (originalConfigurationSet === undefined) delete process.env.SES_CONFIGURATION_SET;
    else process.env.SES_CONFIGURATION_SET = originalConfigurationSet;
}

test.afterEach(restoreEnvironment);

test("maps SES HTML, recipients, sender, attachments, tags, and configuration set", async () => {
    setSesEnvironment();
    let commandInput: SendEmailCommand["input"] | undefined;
    const provider = new SesEmailProvider({
        send: async (sentCommand) => {
            commandInput = (sentCommand as unknown as SendEmailCommand).input;
            return { MessageId: "ses-message-123" };
        },
    });

    const result = await provider.send({
        sender: { name: "ENERGDIVE Team", email: "sender@example.test" },
        to: [{ email: "to@example.test", name: "To Person" }],
        cc: [{ email: "cc@example.test", name: "CC Person" }],
        bcc: [{ email: "bcc@example.test" }],
        replyTo: [{ email: "reply@example.test" }],
        subject: "SES test subject",
        htmlContent: "<p>SES HTML</p>",
        textContent: "SES text",
        attachments: [{ name: "card.pdf", content: "cGRm", contentType: "application/pdf" }],
        tags: ["transactional", "membership"],
        recipientNamePolicy: "omit-when-absent",
    });

    assert.equal(result.provider, "ses");
    assert.equal(result.messageId, "ses-message-123");
    assert.deepEqual(commandInput, {
        FromEmailAddress: "\"ENERGDIVE Team\" <sender@example.test>",
        Destination: {
            ToAddresses: ["\"To Person\" <to@example.test>"],
            CcAddresses: ["\"CC Person\" <cc@example.test>"],
            BccAddresses: ["bcc@example.test"],
        },
        ReplyToAddresses: ["reply@example.test"],
        ConfigurationSetName: "energdive-transactional",
        EmailTags: [
            { Name: "transactional", Value: "true" },
            { Name: "membership", Value: "true" },
        ],
        Content: {
            Simple: {
                Subject: { Data: "SES test subject", Charset: "UTF-8" },
                Body: {
                    Html: { Data: "<p>SES HTML</p>", Charset: "UTF-8" },
                    Text: { Data: "SES text", Charset: "UTF-8" },
                },
                Attachments: [{
                    FileName: "card.pdf",
                    ContentType: "application/pdf",
                    ContentDisposition: "ATTACHMENT",
                    RawContent: Buffer.from("pdf"),
                    ContentTransferEncoding: "BASE64",
                }],
            },
        },
    });
});

test("uses one SDK attempt and invokes a retryable failing transport only once", async () => {
    const defaultProvider = new SesEmailProvider();
    const defaultClient = (defaultProvider as unknown as { client: SESv2Client }).client;
    assert.equal(SES_MAX_ATTEMPTS, 1);
    assert.equal(await defaultClient.config.maxAttempts(), 1);

    setSesEnvironment();
    let attempts = 0;
    const provider = new SesEmailProvider({
        send: async () => {
            attempts++;
            const error = new Error("temporary service failure");
            error.name = "TimeoutError";
            throw error;
        },
    });

    await assert.rejects(
        provider.send({ to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        EmailProviderError
    );
    assert.equal(attempts, 1);
});

test("preserves default recipient fallback and supports omitting an absent name", async () => {
    setSesEnvironment();
    const requests: SendEmailCommand["input"][] = [];
    const provider = new SesEmailProvider({
        send: async (command) => {
            requests.push((command as unknown as SendEmailCommand).input);
            return {};
        },
    });

    await provider.send({ to: [{ email: "default@example.test" }], subject: "Default", htmlContent: "<p>Test</p>" });
    await provider.send({
        to: [{ email: "omit@example.test" }],
        subject: "Omit",
        htmlContent: "<p>Test</p>",
        recipientNamePolicy: "omit-when-absent",
    });

    assert.deepEqual(requests[0].Destination?.ToAddresses, ["\"default@example.test\" <default@example.test>"]);
    assert.deepEqual(requests[1].Destination?.ToAddresses, ["omit@example.test"]);
});

test("encodes Unicode names, escapes quotes and backslashes, and rejects controls", async () => {
    setSesEnvironment();
    let commandInput: SendEmailCommand["input"] | undefined;
    const provider = new SesEmailProvider({
        send: async (command) => {
            commandInput = (command as unknown as SendEmailCommand).input;
            return {};
        },
    });

    await provider.send({
        sender: { email: "sender@example.test", name: "Jöhn \"Admin\"" },
        to: [{ email: "to@example.test", name: "A\\B" }],
        subject: "Test",
        htmlContent: "<p>Test</p>",
    });
    assert.equal(commandInput?.FromEmailAddress, "=?UTF-8?B?SsO2aG4gIkFkbWluIg==?= <sender@example.test>");
    assert.deepEqual(commandInput?.Destination?.ToAddresses, ["\"A\\\\B\" <to@example.test>"]);

    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test", name: "Injected\r\nBcc: bad@example.test" }],
            subject: "Test",
            htmlContent: "<p>Test</p>",
        }),
        (error: unknown) => error instanceof EmailProviderError && error.code === "validation"
    );
});

test("validates attachment Base64, filename, content type, and size limits", async () => {
    setSesEnvironment();
    const provider = new SesEmailProvider({ send: async () => ({}) });
    const base = { to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" };

    await assert.rejects(
        provider.send({ ...base, attachments: [{ name: "bad.pdf", content: "not base64!" }] }),
        /invalid Base64/
    );
    await assert.rejects(
        provider.send({ ...base, attachments: [{ name: "bad\r\n.pdf", content: "cGRm" }] }),
        /filename must not contain control characters/
    );
    await assert.rejects(
        provider.send({ ...base, attachments: [{ name: "bad.pdf", content: "cGRm", contentType: "bad type" }] }),
        /valid MIME type/
    );
    await assert.rejects(
        provider.send({ ...base, attachments: [{ name: "large.pdf", content: Buffer.alloc(10 * 1024 * 1024 + 1).toString("base64") }] }),
        /exceeds the 10 MiB limit/
    );
    await assert.rejects(
        provider.send({
            ...base,
            attachments: Array.from({ length: 4 }, (_, index) => ({
                name: `large-${index}.pdf`,
                content: Buffer.alloc(9 * 1024 * 1024).toString("base64"),
            })),
        }),
        /SES-safe 35 MiB size limit/
    );
});

test("enforces the aggregate 35 MiB limit for body-only and attachment messages", async () => {
    setSesEnvironment();
    const mib = 1024 * 1024;
    const limit = 35 * mib;
    const overhead = 2048;
    const subject = "S";
    let calls = 0;
    const provider = new SesEmailProvider({ send: async () => { calls++; return {}; } });
    const bodyLengthAtLimit = limit - overhead - Buffer.byteLength(subject, "utf8");

    await provider.send({
        to: [{ email: "to@example.test" }],
        subject,
        htmlContent: "x".repeat(bodyLengthAtLimit - 1),
    });
    await provider.send({
        to: [{ email: "to@example.test" }],
        subject,
        htmlContent: "x".repeat(bodyLengthAtLimit),
    });
    assert.equal(calls, 2);

    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            subject,
            htmlContent: "x".repeat(bodyLengthAtLimit + 1),
        }),
        /SES-safe 35 MiB size limit/
    );
    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            subject: "HTML",
            htmlContent: "x".repeat(limit),
        }),
        /SES-safe 35 MiB size limit/
    );
    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            subject: "Text",
            textContent: "x".repeat(limit),
        }),
        /SES-safe 35 MiB size limit/
    );
    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            subject: "Both",
            htmlContent: "x".repeat(18 * mib),
            textContent: "x".repeat(18 * mib),
        }),
        /SES-safe 35 MiB size limit/
    );
    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            subject: "Attachment aggregate",
            htmlContent: "x".repeat(34 * mib),
            attachments: [{ name: "extra.pdf", content: Buffer.alloc(mib).toString("base64") }],
        }),
        /SES-safe 35 MiB size limit/
    );
    assert.equal(calls, 2, "oversized body-only messages must not invoke the SES client");
});

test("enforces the 10 MiB attachment boundary without changing accepted sizes", async () => {
    setSesEnvironment();
    const mib = 1024 * 1024;
    let calls = 0;
    const provider = new SesEmailProvider({ send: async () => { calls++; return {}; } });
    const base = { to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" };

    await provider.send({
        ...base,
        attachments: [{ name: "below.pdf", content: Buffer.alloc(10 * mib - 1).toString("base64") }],
    });
    await provider.send({
        ...base,
        attachments: [{ name: "exact.pdf", content: Buffer.alloc(10 * mib).toString("base64") }],
    });
    await assert.rejects(
        provider.send({
            ...base,
            attachments: [{ name: "above.pdf", content: Buffer.alloc(10 * mib + 1).toString("base64") }],
        }),
        /exceeds the 10 MiB limit/
    );
    assert.equal(calls, 2);
});

test("infers attachment content type and sanitizes safe filename punctuation", async () => {
    setSesEnvironment();
    let commandInput: SendEmailCommand["input"] | undefined;
    const provider = new SesEmailProvider({
        send: async (command) => {
            commandInput = (command as unknown as SendEmailCommand).input;
            return {};
        },
    });

    await provider.send({
        to: [{ email: "to@example.test" }],
        subject: "Test",
        htmlContent: "<p>Test</p>",
        attachments: [{ name: "member/card?.pdf", content: "cGRm" }],
    });
    assert.deepEqual(commandInput?.Content?.Simple?.Attachments, [{
        FileName: "member_card_.pdf",
        ContentType: "application/pdf",
        ContentDisposition: "ATTACHMENT",
        RawContent: Buffer.from("pdf"),
        ContentTransferEncoding: "BASE64",
    }]);
});

test("reports missing SES configuration before invoking the SDK", async () => {
    delete process.env.AWS_REGION;
    delete process.env.SES_CONFIGURATION_SET;
    let calls = 0;
    const provider = new SesEmailProvider({ send: async () => { calls++; return {}; } });

    await assert.rejects(
        provider.send({ to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        (error: unknown) => error instanceof EmailProviderError && error.code === "configuration"
    );
    assert.equal(calls, 0);
});

test("normalizes SES permission and validation errors", async () => {
    setSesEnvironment();
    const provider = new SesEmailProvider({
        send: async () => {
            const error = new Error("not authorized");
            error.name = "AccessDeniedException";
            throw error;
        },
    });

    await assert.rejects(
        provider.send({ to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        (error: unknown) => error instanceof EmailProviderError
            && error.provider === "ses"
            && error.code === "AccessDeniedException"
            && error.message === "SES send failed: not authorized"
            && error.deliveryCertainty === "not-accepted"
    );
});

test("normalizes SES validation errors", async () => {
    setSesEnvironment();
    const provider = new SesEmailProvider({
        send: async () => {
            const error = new Error("Invalid email address");
            error.name = "BadRequestException";
            throw error;
        },
    });

    await assert.rejects(
        provider.send({ to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
        (error: unknown) => error instanceof EmailProviderError
            && error.provider === "ses"
            && error.code === "BadRequestException"
            && error.message === "SES send failed: Invalid email address"
            && error.deliveryCertainty === "not-accepted"
    );
});

test("captures SES HTTP status and keeps timeout, network, and 5xx outcomes uncertain", async () => {
    setSesEnvironment();
    const cases = [
        { name: "MessageRejected", message: "rejected", status: 400, certainty: "not-accepted" },
        { name: "TimeoutError", message: "socket timeout", status: undefined, certainty: "unknown" },
        { name: "NetworkingError", message: "connection reset", status: undefined, certainty: "unknown" },
        { name: "ServiceUnavailableException", message: "service unavailable", status: 503, certainty: "unknown" },
    ] as const;

    for (const expected of cases) {
        const provider = new SesEmailProvider({
            send: async () => {
                const error = new Error(expected.message) as Error & { $metadata?: { httpStatusCode?: number } };
                error.name = expected.name;
                if (expected.status) error.$metadata = { httpStatusCode: expected.status };
                throw error;
            },
        });
        await assert.rejects(
            provider.send({ to: [{ email: "to@example.test" }], subject: "Test", htmlContent: "<p>Test</p>" }),
            (error: unknown) => error instanceof EmailProviderError
                && error.code === expected.name
                && error.httpStatus === expected.status
                && error.deliveryCertainty === expected.certainty
                && error.message === `SES send failed: ${expected.message}`
        );
    }
});

test("rejects Brevo-hosted templates until an SES template mapping is configured", async () => {
    setSesEnvironment();
    const provider = new SesEmailProvider({ send: async () => ({}) });

    await assert.rejects(
        provider.send({
            to: [{ email: "to@example.test" }],
            template: { id: 35, params: { user_name: "Member" } },
        }),
        (error: unknown) => error instanceof EmailProviderError && error.code === "unsupported_template"
    );
});
