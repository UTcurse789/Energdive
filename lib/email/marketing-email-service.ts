import { ListmonkMarketingEmailProvider } from "./providers/listmonk";
import type {
    EmailMessage,
    EmailSendResult,
    MarketingCampaignMessage,
    MarketingCampaignSendResult,
    MarketingEmailProvider,
} from "./types";

export type MarketingEmailProviderName = "listmonk";

function configuredMarketingProviderName(): MarketingEmailProviderName {
    const configured = process.env.MARKETING_EMAIL_PROVIDER?.trim().toLowerCase();

    // Marketing delivery routes exclusively through Listmonk. It never
    // inherits EMAIL_PROVIDER (which is reserved for transactional/operational email).
    if (!configured || configured === "listmonk") return "listmonk";

    // Fail closed: Brevo, SES, or any unconfigured provider cannot be selected
    // for marketing email delivery.
    throw new Error(
        `[MARKETING_EMAIL] Unsupported MARKETING_EMAIL_PROVIDER "${configured}"; only "listmonk" is configured.`
    );
}

/**
 * Routes marketing email independently of the transactional EMAIL_PROVIDER.
 * Listmonk is the sole supported marketing provider.
 */
export class MarketingEmailService {
    constructor(
        private readonly listmonkProvider: MarketingEmailProvider = new ListmonkMarketingEmailProvider()
    ) {}

    async send(message: EmailMessage): Promise<EmailSendResult> {
        // Resolve first so an invalid value cannot invoke any provider.
        configuredMarketingProviderName();
        return this.listmonkProvider.send(message);
    }

    async sendCampaign(campaign: MarketingCampaignMessage): Promise<MarketingCampaignSendResult> {
        configuredMarketingProviderName();
        return this.listmonkProvider.sendCampaign(campaign);
    }

    getProviderName(): MarketingEmailProviderName {
        return configuredMarketingProviderName();
    }
}

export const marketingEmailService = new MarketingEmailService();

