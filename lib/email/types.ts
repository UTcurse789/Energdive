export type EmailRecipient = {
    email: string;
    name?: string;
};

/** Base64-encoded attachment content, matching Brevo's existing API payload. */
export type EmailAttachment = {
    name: string;
    content: string;
    contentType?: string;
};

export type HostedTemplate = {
    /** Provider-managed template identifier. */
    id: number;
    params: Record<string, unknown>;
};

/**
 * Controls whether unnamed recipients receive the legacy email-address name
 * fallback, or omit the name field entirely.
 */
export type RecipientNamePolicy = "default" | "omit-when-absent";

/** Controls parsing requirements for successful provider responses. */
export type SuccessResponseMode = "json" | "accept-any-success";

export type EmailProviderName = "ses";

/**
 * Provider-neutral outbound transactional message.
 *
 * A message supplies either htmlContent/subject or a provider-hosted template.
 */
export type EmailMessage = {
    sender?: EmailRecipient;
    to: EmailRecipient[];
    cc?: EmailRecipient[];
    bcc?: EmailRecipient[];
    replyTo?: EmailRecipient[];
    subject?: string;
    htmlContent?: string;
    textContent?: string;
    attachments?: EmailAttachment[];
    tags?: string[];
    template?: HostedTemplate;
    recipientNamePolicy?: RecipientNamePolicy;
    successResponseMode?: SuccessResponseMode;
};

export type EmailSendResult = {
    provider: string;
    messageId: string | null;
    /** The provider response, retained for integrations that need it. */
    raw: unknown;
};

export type EmailDeliveryCertainty = "not-accepted" | "unknown";

export type EmailProviderErrorMetadata = {
    /** HTTP status reported by the provider, when the adapter can verify it. */
    httpStatus?: number;
    /**
     * Whether the adapter can prove the provider did not accept the message.
     * Unknown outcomes must never be retried automatically.
     */
    deliveryCertainty?: EmailDeliveryCertainty;
};

/** Normalized provider failure for adapters that do not expose HTTP errors. */
export class EmailProviderError extends Error {
    constructor(
        public readonly provider: string,
        public readonly code: string,
        message: string,
        public readonly cause?: unknown,
        metadata: EmailProviderErrorMetadata = {}
    ) {
        super(message);
        this.name = "EmailProviderError";
        this.httpStatus = metadata.httpStatus;
        this.deliveryCertainty = metadata.deliveryCertainty;
    }

    public readonly httpStatus?: number;
    public readonly deliveryCertainty?: EmailDeliveryCertainty;
}

export interface TransactionalEmailProvider {
    send(message: EmailMessage): Promise<EmailSendResult>;
}

export type MarketingCampaignMessage = {
    name: string;
    subject: string;
    lists: number[];
    htmlContent: string;
    textContent?: string;
    contentType?: "html" | "richtext" | "markdown" | "plain" | "visual";
    type?: "regular" | "optin";
    sender?: EmailRecipient;
    replyTo?: EmailRecipient[];
    templateId?: number;
    tags?: string[];
    sendAt?: string;
};

export type MarketingCampaignSendResult = {
    provider: string;
    campaignId: number;
    status: string;
    lists: number[];
    raw: unknown;
};

export interface MarketingEmailProvider {
    send(message: EmailMessage): Promise<EmailSendResult>;
    sendCampaign(campaign: MarketingCampaignMessage): Promise<MarketingCampaignSendResult>;
}
