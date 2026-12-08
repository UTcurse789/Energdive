export { emailService, EmailService } from "./email-service";
export { SesEmailProvider } from "./providers/ses";
export { ListmonkMarketingEmailProvider } from "./providers/listmonk";
export { MarketingEmailService, marketingEmailService } from "./marketing-email-service";
export type {
    EmailAttachment,
    EmailDeliveryCertainty,
    EmailProviderName,
    EmailProviderErrorMetadata,
    EmailMessage,
    EmailRecipient,
    EmailSendResult,
    HostedTemplate,
    MarketingCampaignMessage,
    MarketingCampaignSendResult,
    MarketingEmailProvider,
    TransactionalEmailProvider,
} from "./types";
export { EmailProviderError } from "./types";
