import assert from "node:assert/strict";
import test from "node:test";
import { EmailService } from "./email-service";
import { MarketingEmailService } from "./marketing-email-service";
import type {
    EmailMessage,
    EmailSendResult,
    MarketingCampaignMessage,
    MarketingCampaignSendResult,
    MarketingEmailProvider,
    TransactionalEmailProvider,
} from "./types";

const originalEmailProvider = process.env.EMAIL_PROVIDER;
const originalMarketingProvider = process.env.MARKETING_EMAIL_PROVIDER;

function restoreEnvironment() {
    if (originalEmailProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalEmailProvider;
    if (originalMarketingProvider === undefined) delete process.env.MARKETING_EMAIL_PROVIDER;
    else process.env.MARKETING_EMAIL_PROVIDER = originalMarketingProvider;
}

function recordingTransactionalProvider(name: string, sent: EmailMessage[]): TransactionalEmailProvider {
    return {
        async send(message): Promise<EmailSendResult> {
            sent.push(message);
            return { provider: name, messageId: `${name}-1`, raw: {} };
        },
    };
}

function recordingMarketingProvider(
    sentMessages: EmailMessage[],
    sentCampaigns: MarketingCampaignMessage[]
): MarketingEmailProvider {
    return {
        async send(message): Promise<EmailSendResult> {
            sentMessages.push(message);
            return { provider: "listmonk", messageId: `listmonk-tx-${sentMessages.length}`, raw: {} };
        },
        async sendCampaign(campaign): Promise<MarketingCampaignSendResult> {
            sentCampaigns.push(campaign);
            return {
                provider: "listmonk",
                campaignId: 100 + sentCampaigns.length,
                status: campaign.sendAt ? "scheduled" : "running",
                lists: campaign.lists,
                raw: {},
            };
        },
    };
}

const message: EmailMessage = {
    to: [{ email: "reader@example.test" }],
    subject: "Marketing message",
    htmlContent: "<p>Marketing message</p>",
};

const campaign: MarketingCampaignMessage = {
    name: "Weekly Newsletter Broadcast",
    subject: "Energy Markets Weekly",
    lists: [3, 4],
    htmlContent: "<p>Weekly briefing</p>",
    tags: ["weekly"],
};

test.afterEach(restoreEnvironment);

test("EMAIL_PROVIDER=ses keeps transactional sends on SES while marketing routes to Listmonk", async () => {
    const sesSent: EmailMessage[] = [];
    const listmonkSent: EmailMessage[] = [];
    const listmonkCampaigns: MarketingCampaignMessage[] = [];

    const transactionalService = new EmailService(
        recordingTransactionalProvider("ses", sesSent)
    );
    const marketingService = new MarketingEmailService(
        recordingMarketingProvider(listmonkSent, listmonkCampaigns)
    );

    process.env.EMAIL_PROVIDER = "ses";
    delete process.env.MARKETING_EMAIL_PROVIDER;

    await transactionalService.send(message);
    await marketingService.send(message);
    const campaignResult = await marketingService.sendCampaign(campaign);

    assert.equal(sesSent.length, 1);
    assert.equal(listmonkSent.length, 1);
    assert.equal(listmonkCampaigns.length, 1);
    assert.equal(campaignResult.provider, "listmonk");
    assert.equal(campaignResult.status, "running");
    assert.equal(marketingService.getProviderName(), "listmonk");
});

test("unsupported EMAIL_PROVIDER=brevo fails closed on transactional sends while marketing stays operational on Listmonk", async () => {
    const sesSent: EmailMessage[] = [];
    const listmonkSent: EmailMessage[] = [];
    const listmonkCampaigns: MarketingCampaignMessage[] = [];

    const transactionalService = new EmailService(
        recordingTransactionalProvider("ses", sesSent)
    );
    const marketingService = new MarketingEmailService(
        recordingMarketingProvider(listmonkSent, listmonkCampaigns)
    );

    process.env.EMAIL_PROVIDER = "brevo";
    process.env.MARKETING_EMAIL_PROVIDER = "listmonk";

    await assert.rejects(transactionalService.send(message), /Unsupported EMAIL_PROVIDER/);
    await marketingService.send(message);

    assert.equal(sesSent.length, 0);
    assert.equal(listmonkSent.length, 1);
});

test("unsupported marketing providers (including brevo and ses) fail closed before any provider is called", async () => {
    for (const unsupported of ["brevo", "ses", "not-a-provider"]) {
        const listmonkSent: EmailMessage[] = [];
        const listmonkCampaigns: MarketingCampaignMessage[] = [];
        const marketingService = new MarketingEmailService(
            recordingMarketingProvider(listmonkSent, listmonkCampaigns)
        );
        process.env.EMAIL_PROVIDER = "ses";
        process.env.MARKETING_EMAIL_PROVIDER = unsupported;

        await assert.rejects(marketingService.send(message), /Unsupported MARKETING_EMAIL_PROVIDER/);
        await assert.rejects(marketingService.sendCampaign(campaign), /Unsupported MARKETING_EMAIL_PROVIDER/);
        assert.equal(listmonkSent.length, 0, unsupported);
        assert.equal(listmonkCampaigns.length, 0, unsupported);
    }
});
