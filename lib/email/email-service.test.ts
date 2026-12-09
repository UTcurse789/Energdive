import assert from "node:assert/strict";
import test from "node:test";
import { EmailService, emailService } from "./email-service";
import { SesEmailProvider } from "./providers/ses";
import { EmailProviderError } from "./types";

const originalAwsRegion = process.env.AWS_REGION;
const originalSesConfigSet = process.env.SES_CONFIGURATION_SET;
const originalSesFromEmail = process.env.SES_FROM_EMAIL;
const originalSesFromName = process.env.SES_FROM_NAME;
const originalFromEmail = process.env.FROM_EMAIL;
const originalFromName = process.env.FROM_NAME;
const originalEmailProvider = process.env.EMAIL_PROVIDER;

function restoreEnvironment() {
    if (originalAwsRegion === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = originalAwsRegion;
    if (originalSesConfigSet === undefined) delete process.env.SES_CONFIGURATION_SET;
    else process.env.SES_CONFIGURATION_SET = originalSesConfigSet;
    if (originalSesFromEmail === undefined) delete process.env.SES_FROM_EMAIL;
    else process.env.SES_FROM_EMAIL = originalSesFromEmail;
    if (originalSesFromName === undefined) delete process.env.SES_FROM_NAME;
    else process.env.SES_FROM_NAME = originalSesFromName;
    if (originalFromEmail === undefined) delete process.env.FROM_EMAIL;
    else process.env.FROM_EMAIL = originalFromEmail;
    if (originalFromName === undefined) delete process.env.FROM_NAME;
    else process.env.FROM_NAME = originalFromName;
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
}

test.afterEach(() => {
    restoreEnvironment();
});

test("defaults EMAIL_PROVIDER to ses and selects SesEmailProvider", () => {
    const service = new EmailService();
    delete process.env.EMAIL_PROVIDER;
    assert.equal(service.getProviderName(), "ses");
    assert.ok(service.getProvider() instanceof SesEmailProvider);

    process.env.EMAIL_PROVIDER = "SES";
    assert.equal(service.getProviderName(), "ses");
    assert.ok(service.getProvider() instanceof SesEmailProvider);
});

test("fails closed when EMAIL_PROVIDER is set to brevo or any unsupported provider", () => {
    const service = new EmailService();

    for (const unsupported of ["brevo", "listmonk", "sendgrid", "invalid"]) {
        process.env.EMAIL_PROVIDER = unsupported;
        assert.throws(
            () => service.getProviderName(),
            (error: unknown) =>
                error instanceof EmailProviderError &&
                error.provider === "ses" &&
                error.code === "configuration" &&
                error.deliveryCertainty === "not-accepted" &&
                new RegExp(unsupported).test(error.message)
        );
        assert.throws(
            () => service.getProvider(),
            (error: unknown) => error instanceof EmailProviderError && error.code === "configuration"
        );
    }
});

test("rejects explicit non-SES providers in sendWithProvider", async () => {
    const service = new EmailService({
        send: async () => ({ provider: "ses", messageId: "ses-1", raw: {} }),
    });

    await assert.rejects(
        service.sendWithProvider("brevo" as never, {
            to: [{ email: "one@example.test" }],
            subject: "Blocked",
            htmlContent: "<p>Blocked</p>",
        }),
        (error: unknown) =>
            error instanceof EmailProviderError &&
            error.provider === "ses" &&
            error.code === "configuration" &&
            error.deliveryCertainty === "not-accepted"
    );
});

test("forwards HTML, text, cc, bcc, replyTo, attachments, and tags through SES", async () => {
    process.env.AWS_REGION = "ap-south-1";
    process.env.SES_CONFIGURATION_SET = "energdive-transactional";
    process.env.SES_FROM_EMAIL = "mailer@info.energdive.com";
    process.env.SES_FROM_NAME = "ENERGDIVE Mailer";

    const sentInputs: unknown[] = [];
    const service = new EmailService(
        new SesEmailProvider({
            send: async (command) => {
                sentInputs.push((command as { input: unknown }).input);
                return { MessageId: "ses-msg-42" };
            },
        })
    );

    const result = await service.send({
        to: [{ email: "one@example.test" }, { email: "two@example.test", name: "Two" }],
        cc: [{ email: "cc@example.test", name: "CC User" }],
        bcc: [{ email: "bcc@example.test" }],
        replyTo: [{ email: "reply@example.test", name: "Reply Desk" }],
        subject: "SES Forward Test",
        htmlContent: "<p>Hello</p>",
        textContent: "Hello plain",
        attachments: [{ name: "card.pdf", content: Buffer.from("pdf").toString("base64") }],
        tags: ["transactional", "unit-test"],
    });

    assert.equal(result.provider, "ses");
    assert.equal(result.messageId, "ses-msg-42");
    assert.equal(sentInputs.length, 1);

    const input = sentInputs[0] as {
        FromEmailAddress: string;
        Destination: { ToAddresses?: string[]; CcAddresses?: string[]; BccAddresses?: string[] };
        ReplyToAddresses?: string[];
        ConfigurationSetName?: string;
        EmailTags?: Array<{ Name: string; Value: string }>;
        Content: {
            Simple?: {
                Subject?: { Data?: string };
                Body?: { Html?: { Data?: string }; Text?: { Data?: string } };
                Attachments?: Array<{ FileName?: string; ContentType?: string; RawContent?: Uint8Array }>;
            };
        };
    };
    assert.equal(input.FromEmailAddress, '"ENERGDIVE Mailer" <mailer@info.energdive.com>');
    assert.deepEqual(input.Destination.ToAddresses, ['"one@example.test" <one@example.test>', '"Two" <two@example.test>']);
    assert.deepEqual(input.Destination.CcAddresses, ['"CC User" <cc@example.test>']);
    assert.deepEqual(input.Destination.BccAddresses, ['"bcc@example.test" <bcc@example.test>']);
    assert.deepEqual(input.ReplyToAddresses, ['"Reply Desk" <reply@example.test>']);
    assert.equal(input.ConfigurationSetName, "energdive-transactional");
    assert.equal(input.Content.Simple?.Subject?.Data, "SES Forward Test");
    assert.equal(input.Content.Simple?.Body?.Html?.Data, "<p>Hello</p>");
    assert.equal(input.Content.Simple?.Body?.Text?.Data, "Hello plain");
    assert.equal(input.Content.Simple?.Attachments?.[0]?.FileName, "card.pdf");
    assert.equal(input.Content.Simple?.Attachments?.[0]?.ContentType, "application/pdf");
});

test("singleton emailService selects ses by default without Brevo configuration", () => {
    delete process.env.EMAIL_PROVIDER;
    delete process.env.BREVO_API_KEY;
    assert.equal(emailService.getProviderName(), "ses");
    assert.ok(emailService.getProvider() instanceof SesEmailProvider);
});
