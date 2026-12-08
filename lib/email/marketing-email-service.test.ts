import assert from "node:assert/strict";
import test from "node:test";
import { EmailService } from "./email-service";
import { MarketingEmailService } from "./marketing-email-service";
import type { EmailMessage, EmailSendResult, TransactionalEmailProvider } from "./types";

const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalMarketingProvider = process.env.MARKETING_EMAIL_PROVIDER;

function restoreEnvironment() {
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
    if (originalMarketingProvider === undefined) delete process.env.MARKETING_EMAIL_PROVIDER;
    else process.env.MARKETING_EMAIL_PROVIDER = originalMarketingProvider;
}

function recordingProvider(name: string, sent: EmailMessage[]): TransactionalEmailProvider {
    return {
        async send(message): Promise<EmailSendResult> {
            sent.push(message);
            return { provider: name, messageId: `${name}-1`, raw: {} };
        },
    };
}

const message: EmailMessage = {
    to: [{ email: "reader@example.test" }],
    subject: "Marketing message",
    htmlContent: "<p>Marketing message</p>",
};

test.afterEach(restoreEnvironment);

test("EMAIL_PROVIDER=ses keeps transactional sends on SES while default marketing stays on Brevo", async () => {
    const brevoSent: EmailMessage[] = [];
    const sesSent: EmailMessage[] = [];
    const transactionalService = new EmailService(
        recordingProvider("brevo", brevoSent),
        recordingProvider("ses", sesSent)
    );
    const marketingService = new MarketingEmailService(transactionalService);

    process.env.EMAIL_PROVIDER = "ses";
    delete process.env.MARKETING_EMAIL_PROVIDER;

    await transactionalService.send(message);
    await marketingService.send(message);

    assert.equal(sesSent.length, 1);
    assert.equal(brevoSent.length, 1);
    assert.equal(marketingService.getProviderName(), "brevo");
});

test("EMAIL_PROVIDER=brevo delivers transactional and marketing messages once each", async () => {
    const brevoSent: EmailMessage[] = [];
    const sesSent: EmailMessage[] = [];
    const transactionalService = new EmailService(
        recordingProvider("brevo", brevoSent),
        recordingProvider("ses", sesSent)
    );
    const marketingService = new MarketingEmailService(transactionalService);

    process.env.EMAIL_PROVIDER = "brevo";
    process.env.MARKETING_EMAIL_PROVIDER = "brevo";

    await transactionalService.send(message);
    await marketingService.send(message);

    assert.equal(brevoSent.length, 2);
    assert.equal(sesSent.length, 0);
});

test("unsupported marketing providers fail closed before either provider is called", async () => {
    for (const unsupported of ["ses", "listmonk", "not-a-provider"]) {
        const brevoSent: EmailMessage[] = [];
        const sesSent: EmailMessage[] = [];
        const transactionalService = new EmailService(
            recordingProvider("brevo", brevoSent),
            recordingProvider("ses", sesSent)
        );
        const marketingService = new MarketingEmailService(transactionalService);
        process.env.EMAIL_PROVIDER = "ses";
        process.env.MARKETING_EMAIL_PROVIDER = unsupported;

        await assert.rejects(marketingService.send(message), /Unsupported MARKETING_EMAIL_PROVIDER/);
        assert.equal(brevoSent.length, 0, unsupported);
        assert.equal(sesSent.length, 0, unsupported);
    }
});
