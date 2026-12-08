import type {
    EmailMessage,
    EmailRecipient,
    EmailSendResult,
    RecipientNamePolicy,
    TransactionalEmailProvider,
} from "../types";
import { EmailProviderError } from "../types";

const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const DEFAULT_FROM_EMAIL = "no-reply@info.energdive.com";
const DEFAULT_FROM_NAME = "ENERGDIVE";

function formatRecipient(
    recipient: EmailRecipient,
    preserveOptionalName: boolean,
    recipientNamePolicy: RecipientNamePolicy
) {
    if (preserveOptionalName || recipientNamePolicy === "omit-when-absent") {
        return {
            email: recipient.email,
            ...(recipient.name ? { name: recipient.name } : {}),
        };
    }

    return {
        email: recipient.email,
        name: recipient.name || recipient.email,
    };
}

function parseOptionalJsonResponse(text: string): { raw: unknown; messageId: string | null } {
    const raw: unknown = text
        ? (() => {
            try {
                return JSON.parse(text);
            } catch {
                return { raw: text };
            }
        })()
        : {};
    const messageId = typeof (raw as { messageId?: unknown })?.messageId === "string"
        ? (raw as { messageId: string }).messageId
        : null;

    return { raw, messageId };
}

function transportErrorCode(error: unknown): string {
    if (error && typeof error === "object" && "name" in error && typeof error.name === "string" && error.name) {
        return error.name;
    }
    return "network_error";
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function certaintyForBrevoStatus(status: number): "not-accepted" | "unknown" {
    // Preserve the digest worker's established retryable HTTP policy. A 5xx
    // response is deliberately unknown because the acceptance outcome is not
    // sufficiently certain to risk an automatic duplicate send.
    return [400, 401, 403, 404, 422, 429].includes(status) ? "not-accepted" : "unknown";
}

/**
 * Brevo implementation of the provider-neutral transactional-email contract.
 * Its payload deliberately matches the existing Brevo REST integration.
 */
export class BrevoEmailProvider implements TransactionalEmailProvider {
    async send(message: EmailMessage): Promise<EmailSendResult> {
        const apiKey = process.env.BREVO_API_KEY || "";
        if (!apiKey) {
            throw new Error("BREVO_API_KEY is not configured");
        }

        const usesHostedTemplate = Boolean(message.template);
        const recipientNamePolicy = message.recipientNamePolicy || "default";
        const sender = message.sender || {
            name: process.env.FROM_NAME || DEFAULT_FROM_NAME,
            email: process.env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
        };

        const body: Record<string, unknown> = {
            sender: { email: sender.email, name: sender.name },
            to: message.to.map((recipient) => formatRecipient(
                recipient,
                usesHostedTemplate,
                recipientNamePolicy
            )),
        };

        if (message.template) {
            body.templateId = message.template.id;
            body.params = message.template.params;
        } else {
            body.subject = message.subject;
            body.htmlContent = message.htmlContent;
        }

        if (message.attachments && message.attachments.length > 0) {
            // Brevo's existing REST payload supports only the legacy name/content shape.
            body.attachment = message.attachments.map(({ name, content }) => ({ name, content }));
        }
        if (message.tags && message.tags.length > 0) {
            body.tags = message.tags;
        }

        let response: Response;
        try {
            response = await fetch(BREVO_API_URL, {
                method: "POST",
                headers: {
                    "api-key": apiKey,
                    "Content-Type": "application/json",
                    Accept: "application/json",
                },
                body: JSON.stringify(body),
            });
        } catch (error) {
            // Preserve the original transport message while exposing a safe,
            // provider-neutral unknown-outcome classification.
            throw new EmailProviderError(
                "brevo",
                transportErrorCode(error),
                errorMessage(error),
                error,
                { deliveryCertainty: "unknown" }
            );
        }

        if (!response.ok) {
            const errorText = await response.text();
            const providerError = usesHostedTemplate
                ? errorText || response.statusText
                : errorText;
            throw new EmailProviderError(
                "brevo",
                `http_${response.status}`,
                `Brevo API ${response.status}: ${providerError}`,
                undefined,
                {
                    httpStatus: response.status,
                    deliveryCertainty: certaintyForBrevoStatus(response.status),
                }
            );
        }

        if (usesHostedTemplate || message.successResponseMode === "accept-any-success") {
            // The legacy hosted-template helper returns a usable result for a
            // successful empty or non-JSON response. The same behavior is
            // available as an opt-in for legacy status-only callers.
            const text = await response.text();
            const { raw, messageId } = parseOptionalJsonResponse(text);

            return { provider: "brevo", messageId, raw };
        }

        // Existing sendEmail expects Brevo's JSON success response and surfaces
        // JSON parsing errors rather than masking them.
        const raw = (await response.json()) as { messageId?: string };
        return {
            provider: "brevo",
            messageId: raw.messageId || null,
            raw,
        };
    }
}
