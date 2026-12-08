import { BrevoEmailProvider } from "./providers/brevo";
import { SesEmailProvider } from "./providers/ses";
import type {
    EmailProviderName,
    EmailMessage,
    EmailSendResult,
    TransactionalEmailProvider,
} from "./types";

function configuredProviderName(): EmailProviderName {
    const configured = process.env.EMAIL_PROVIDER?.trim().toLowerCase();
    if (!configured || configured === "brevo") return "brevo";
    if (configured === "ses") return "ses";

    console.warn(`[EMAIL] Unsupported EMAIL_PROVIDER "${configured}"; defaulting to Brevo.`);
    return "brevo";
}

class EmailService {
    constructor(
        private readonly brevoProvider: TransactionalEmailProvider = new BrevoEmailProvider(),
        private readonly sesProvider: TransactionalEmailProvider = new SesEmailProvider()
    ) {}

    send(message: EmailMessage): Promise<EmailSendResult> {
        return this.getProvider().send(message);
    }

    sendWithProvider(providerName: EmailProviderName, message: EmailMessage): Promise<EmailSendResult> {
        return this.getProvider(providerName).send(message);
    }

    getProvider(providerName: EmailProviderName = configuredProviderName()): TransactionalEmailProvider {
        return providerName === "ses" ? this.sesProvider : this.brevoProvider;
    }

    getProviderName(): EmailProviderName {
        return configuredProviderName();
    }
}

/** Brevo remains the default provider unless EMAIL_PROVIDER is explicitly set to ses. */
export const emailService = new EmailService();

export { EmailService };
