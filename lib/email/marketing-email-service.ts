import { emailService, type EmailService } from "./email-service";
import type { EmailMessage, EmailSendResult } from "./types";

export type MarketingEmailProviderName = "brevo";

function configuredMarketingProviderName(): MarketingEmailProviderName {
    const configured = process.env.MARKETING_EMAIL_PROVIDER?.trim().toLowerCase();

    // Marketing delivery historically used Brevo. Keep that route when the
    // variable is absent, but never inherit EMAIL_PROVIDER (which is reserved
    // for transactional and operational email).
    if (!configured || configured === "brevo") return "brevo";

    // Fail closed: a future provider must have an implemented, reviewed
    // adapter before it can be selected. In particular, never select SES.
    throw new Error(
        `[MARKETING_EMAIL] Unsupported MARKETING_EMAIL_PROVIDER "${configured}"; only "brevo" is configured.`
    );
}

/**
 * Routes marketing email independently of the transactional EMAIL_PROVIDER.
 * Brevo is the sole supported marketing provider until a dedicated marketing
 * provider adapter is implemented and tested.
 */
export class MarketingEmailService {
    constructor(
        private readonly deliveryService: Pick<EmailService, "sendWithProvider"> = emailService
    ) {}

    async send(message: EmailMessage): Promise<EmailSendResult> {
        // Resolve first so an invalid value cannot invoke any provider.
        const providerName = configuredMarketingProviderName();
        return this.deliveryService.sendWithProvider(providerName, message);
    }

    getProviderName(): MarketingEmailProviderName {
        return configuredMarketingProviderName();
    }
}

export const marketingEmailService = new MarketingEmailService();

