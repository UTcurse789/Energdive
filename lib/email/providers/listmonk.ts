import {
    getListmonkConfig,
    ListmonkApiError,
    ListmonkClient,
    ListmonkConfigurationError,
    type ListmonkConfig,
    type ListmonkFetch,
} from "../../listmonk";
import {
    EmailProviderError,
    type EmailMessage,
    type EmailRecipient,
    type EmailSendResult,
    type MarketingCampaignMessage,
    type MarketingCampaignSendResult,
    type MarketingEmailProvider,
} from "../types";

const DEFAULT_MARKETING_FROM_EMAIL = "insights@updates.energdive.com";
const DEFAULT_MARKETING_FROM_NAME = "ENERGDIVE Intelligence";
const DEFINITE_REJECTION_STATUSES = new Set([400, 401, 403, 404, 422, 429]);

function formatSenderAddress(sender?: EmailRecipient): string {
    const resolved = sender || {
        email: process.env.DIGEST_FROM_EMAIL || process.env.FROM_EMAIL || DEFAULT_MARKETING_FROM_EMAIL,
        name: process.env.DIGEST_FROM_NAME || process.env.FROM_NAME || DEFAULT_MARKETING_FROM_NAME,
    };
    const email = resolved.email.trim();
    const name = resolved.name?.trim();
    return name ? `${name} <${email}>` : email;
}

function buildHeaders(message: { replyTo?: EmailRecipient[]; tags?: string[] }): Array<Record<string, string>> | undefined {
    const headers: Array<Record<string, string>> = [];
    if (message.replyTo && message.replyTo.length > 0) {
        const replyTo = message.replyTo
            .map((recipient) => (recipient.name?.trim() ? `${recipient.name.trim()} <${recipient.email.trim()}>` : recipient.email.trim()))
            .join(", ");
        if (replyTo) headers.push({ "Reply-To": replyTo });
    }
    if (message.tags && message.tags.length > 0) {
        headers.push({ "X-Tags": message.tags.join(",") });
    }
    return headers.length > 0 ? headers : undefined;
}

function toProviderError(error: unknown, fallbackCertainty?: "not-accepted" | "unknown"): EmailProviderError {
    if (error instanceof EmailProviderError) return error;

    if (error instanceof ListmonkConfigurationError) {
        return new EmailProviderError("listmonk", "configuration", error.message, error, {
            deliveryCertainty: "not-accepted",
        });
    }

    if (error instanceof ListmonkApiError) {
        const certainty = error.httpStatus !== undefined
            ? (DEFINITE_REJECTION_STATUSES.has(error.httpStatus) ? "not-accepted" : "unknown")
            : (fallbackCertainty || "unknown");
        return new EmailProviderError(
            "listmonk",
            error.httpStatus !== undefined ? `http_${error.httpStatus}` : "transport_error",
            error.message,
            error,
            {
                httpStatus: error.httpStatus,
                deliveryCertainty: certainty,
            }
        );
    }

    const message = error instanceof Error ? error.message : String(error);
    return new EmailProviderError("listmonk", "send_failed", message, error, {
        deliveryCertainty: fallbackCertainty || "unknown",
    });
}

export class ListmonkMarketingEmailProvider implements MarketingEmailProvider {
    constructor(
        private readonly clientFactory: () => ListmonkClient = () => new ListmonkClient(getListmonkConfig()),
        private readonly configProvider: () => ListmonkConfig = () => getListmonkConfig(),
        private readonly fetcher?: ListmonkFetch
    ) {}

    private createClient(): ListmonkClient {
        if (this.fetcher) {
            return new ListmonkClient(this.configProvider(), this.fetcher);
        }
        return this.clientFactory();
    }

    async send(message: EmailMessage): Promise<EmailSendResult> {
        if (!message.to || message.to.length === 0) {
            throw new EmailProviderError("listmonk", "validation", "At least one recipient is required", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }

        if (!message.template && (!message.subject || (!message.htmlContent && !message.textContent))) {
            throw new EmailProviderError("listmonk", "validation", "Listmonk marketing email requires a subject and content", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }

        try {
            const client = this.createClient();
            const fromEmail = formatSenderAddress(message.sender);
            const headers = buildHeaders(message);
            const emails = message.to.map((recipient) => recipient.email.trim().toLowerCase());
            const contentType = message.htmlContent ? "html" : "plain";
            const data = message.template
                ? message.template.params
                : {
                    subject: message.subject || "",
                    htmlContent: message.htmlContent || message.textContent || "",
                    textContent: message.textContent || "",
                    recipientName: message.to[0]?.name || "",
                };

            const result = await client.sendTransactional({
                ...(emails.length === 1 ? { subscriberEmail: emails[0] } : { subscriberEmails: emails }),
                subscriberMode: "fallback",
                ...(message.template ? { templateId: message.template.id } : {}),
                subject: message.subject,
                fromEmail,
                contentType,
                data,
                headers,
                attachments: message.attachments,
            });

            return {
                provider: "listmonk",
                messageId: result.messageId,
                raw: result.raw,
            };
        } catch (error) {
            throw toProviderError(error);
        }
    }

    async sendCampaign(campaign: MarketingCampaignMessage): Promise<MarketingCampaignSendResult> {
        if (!campaign.name?.trim() || !campaign.subject?.trim() || !campaign.htmlContent?.trim()) {
            throw new EmailProviderError("listmonk", "validation", "Campaign requires name, subject, and htmlContent", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }

        try {
            const client = this.createClient();
            const fromEmail = formatSenderAddress(campaign.sender);
            const headers = buildHeaders(campaign);

            const created = await client.createCampaign({
                name: campaign.name,
                subject: campaign.subject,
                lists: campaign.lists,
                body: campaign.htmlContent,
                altbody: campaign.textContent,
                contentType: campaign.contentType || "html",
                type: campaign.type || "regular",
                fromEmail,
                templateId: campaign.templateId,
                tags: campaign.tags,
                sendAt: campaign.sendAt,
                headers,
            });

            const started = await client.updateCampaignStatus(
                created.id,
                campaign.sendAt ? "scheduled" : "running"
            );

            return {
                provider: "listmonk",
                campaignId: started.id || created.id,
                status: started.status,
                lists: started.lists.length > 0 ? started.lists : created.lists,
                raw: started,
            };
        } catch (error) {
            throw toProviderError(error);
        }
    }
}
