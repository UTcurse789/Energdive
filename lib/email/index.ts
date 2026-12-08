export { emailService, EmailService } from "./email-service";
export { BrevoEmailProvider } from "./providers/brevo";
export { SesEmailProvider } from "./providers/ses";
export type {
    EmailAttachment,
    EmailDeliveryCertainty,
    EmailProviderName,
    EmailProviderErrorMetadata,
    EmailMessage,
    EmailRecipient,
    EmailSendResult,
    HostedTemplate,
    TransactionalEmailProvider,
} from "./types";
export { EmailProviderError } from "./types";
