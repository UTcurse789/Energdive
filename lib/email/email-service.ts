import { SesEmailProvider } from "./providers/ses";
import {
    EmailProviderError,
    type EmailProviderName,
    type EmailMessage,
    type EmailSendResult,
    type TransactionalEmailProvider,
} from "./types";

function configuredProviderName(): EmailProviderName {
    const configured = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
    if (!configured || configured === "ses") return "ses";

    throw new EmailProviderError(
        "ses",
        "configuration",
        `[EMAIL] Unsupported EMAIL_PROVIDER "${configured}"; only "ses" is configured.`,
        undefined,
        { deliveryCertainty: "not-accepted" }
    );
}

class EmailService {
    constructor(
        private readonly sesProvider: TransactionalEmailProvider = new SesEmailProvider()
    ) {}

    async send(message: EmailMessage): Promise<EmailSendResult> {
        return this.getProvider().send(message);
    }

    async sendWithProvider(providerName: EmailProviderName, message: EmailMessage): Promise<EmailSendResult> {
        return this.getProvider(providerName).send(message);
    }

    getProvider(providerName: EmailProviderName = configuredProviderName()): TransactionalEmailProvider {
        if (providerName !== "ses") {
            throw new EmailProviderError(
                "ses",
                "configuration",
                `[EMAIL] Unsupported EMAIL_PROVIDER "${String(providerName)}"; only "ses" is configured.`,
                undefined,
                { deliveryCertainty: "not-accepted" }
            );
        }
        return this.sesProvider;
    }

    getProviderName(): EmailProviderName {
        return configuredProviderName();
    }
}

/** AWS SES is the sole transactional and operational email provider. */
export const emailService = new EmailService();

export { EmailService };
