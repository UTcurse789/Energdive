import {
    SESv2Client,
    SendEmailCommand,
    type SendEmailCommandInput,
} from "@aws-sdk/client-sesv2";
import {
    EmailProviderError,
    type EmailMessage,
    type EmailRecipient,
    type EmailSendResult,
    type TransactionalEmailProvider,
} from "../types";

const DEFAULT_FROM_EMAIL = "no-reply@info.energdive.com";
const DEFAULT_FROM_NAME = "ENERGDIVE";
/** SES accepts up to 40 MiB after MIME/Base64 encoding; reserve headroom for MIME parts and bodies. */
const MAX_SES_MESSAGE_BYTES = 35 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MIME_PART_OVERHEAD_BYTES = 2048;
export const SES_MAX_ATTEMPTS = 1;

type SesClient = Pick<SESv2Client, "send">;

function validationError(message: string): EmailProviderError {
    return new EmailProviderError("ses", "validation", message, undefined, {
        deliveryCertainty: "not-accepted",
    });
}

function rejectControlCharacters(value: string, field: string) {
    if (/[\u0000-\u001F\u007F]/.test(value)) {
        throw validationError(`${field} must not contain control characters`);
    }
}

function formatDisplayName(value: string): string {
    const name = value.normalize("NFC").trim();
    rejectControlCharacters(name, "Display name");
    if (!name) throw validationError("Display name must not be empty");

    if (/^[\x20-\x7E]+$/.test(name)) {
        return `"${name.replace(/(["\\])/g, "\\$1")}"`;
    }

    return `=?UTF-8?B?${Buffer.from(name, "utf8").toString("base64")}?=`;
}

function toAddress(recipient: EmailRecipient, fallbackName?: string): string {
    const email = recipient.email.trim();
    rejectControlCharacters(email, "Email address");
    if (!email || /\s/.test(email)) throw validationError("Email address must be a non-empty address without whitespace");

    const name = recipient.name || fallbackName;
    return name ? `${formatDisplayName(name)} <${email}>` : email;
}

function toRecipientAddress(recipient: EmailRecipient, policy: EmailMessage["recipientNamePolicy"]): string {
    return toAddress(recipient, policy === "omit-when-absent" ? undefined : recipient.email);
}

function sanitizeFilename(value: string): string {
    const filename = value.trim();
    rejectControlCharacters(filename, "Attachment filename");
    if (!filename) throw validationError("Attachment filename must not be empty");

    const withoutPathSeparators = filename.replace(/[\\/]/g, "_");
    return withoutPathSeparators.replace(/[^\p{L}\p{N}._() -]/gu, "_");
}

function inferContentType(filename: string, specified?: string): string {
    if (specified) {
        rejectControlCharacters(specified, "Attachment content type");
        if (!/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/.test(specified)) {
            throw validationError("Attachment content type must be a valid MIME type");
        }
        return specified;
    }

    const extension = filename.split(".").pop()?.toLowerCase();
    const contentTypes: Record<string, string> = {
        pdf: "application/pdf",
        csv: "text/csv",
        txt: "text/plain",
        json: "application/json",
        xml: "application/xml",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        gif: "image/gif",
        webp: "image/webp",
        doc: "application/msword",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xls: "application/vnd.ms-excel",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ppt: "application/vnd.ms-powerpoint",
        pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        zip: "application/zip",
    };
    return (extension && contentTypes[extension]) || "application/octet-stream";
}

function decodeBase64(value: string, filename: string): Buffer {
    const firstPadding = value.indexOf("=");
    const hasValidCharacters = /^[A-Za-z0-9+/=]*$/.test(value);
    const hasValidPadding = firstPadding === -1
        || (firstPadding >= value.length - 2 && /^={1,2}$/.test(value.slice(firstPadding)));
    if (!hasValidCharacters || !hasValidPadding || value.length % 4 !== 0) {
        throw validationError(`Attachment "${filename}" has invalid Base64 content`);
    }

    const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
    const estimatedBytes = (value.length / 4) * 3 - padding;
    if (estimatedBytes > MAX_ATTACHMENT_BYTES) {
        throw validationError(`Attachment "${filename}" exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB limit`);
    }
    const content = Buffer.from(value, "base64");
    if (content.byteLength > MAX_ATTACHMENT_BYTES) {
        throw validationError(`Attachment "${filename}" exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB limit`);
    }
    return content;
}

function base64Size(bytes: number): number {
    return Math.ceil(bytes / 3) * 4;
}

function toTag(tag: string) {
    return { Name: tag, Value: "true" };
}

function messageError(error: unknown) {
    if (error instanceof Error) return error.message;
    return String(error);
}

type AwsSdkError = {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
};

function awsErrorCode(error: unknown): string {
    if (error && typeof error === "object") {
        const candidate = error as AwsSdkError;
        if (typeof candidate.name === "string" && candidate.name) return candidate.name;
        if (typeof candidate.code === "string" && candidate.code) return candidate.code;
    }
    return "send_failed";
}

function awsHttpStatus(error: unknown): number | undefined {
    if (!error || typeof error !== "object") return undefined;
    const status = (error as AwsSdkError).$metadata?.httpStatusCode;
    return typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
        ? status
        : undefined;
}

function sesDeliveryCertainty(code: string, httpStatus?: number): "not-accepted" | "unknown" {
    // These service exceptions are explicit rejections before SES accepts the
    // message. All other failures, including 5xx and transport failures, stay
    // unknown to protect against duplicate delivery.
    const explicitRejections = new Set([
        "AccessDeniedException",
        "BadRequestException",
        "ConfigurationSetDoesNotExistException",
        "MailFromDomainNotVerifiedException",
        "MessageRejected",
    ]);
    if (explicitRejections.has(code)) return "not-accepted";
    return [400, 401, 403, 404, 422, 429].includes(httpStatus || 0)
        ? "not-accepted"
        : "unknown";
}

/** Amazon SES v2 implementation using the AWS SDK default credential provider chain. */
export class SesEmailProvider implements TransactionalEmailProvider {
    private readonly client: SesClient;

    constructor(client: SesClient = new SESv2Client({ maxAttempts: SES_MAX_ATTEMPTS })) {
        this.client = client;
    }

    async send(message: EmailMessage): Promise<EmailSendResult> {
        const region = process.env.AWS_REGION;
        const configurationSet = process.env.SES_CONFIGURATION_SET;
        if (!region) {
            throw new EmailProviderError("ses", "configuration", "AWS_REGION is not configured", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }
        if (!configurationSet) {
            throw new EmailProviderError("ses", "configuration", "SES_CONFIGURATION_SET is not configured", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }
        if (message.template) {
            throw new EmailProviderError(
                "ses",
                "unsupported_template",
                "SES hosted-template mapping is not configured",
                undefined,
                { deliveryCertainty: "not-accepted" }
            );
        }
        if (!message.subject || (!message.htmlContent && !message.textContent)) {
            throw new EmailProviderError("ses", "validation", "SES requires a subject and email content", undefined, {
                deliveryCertainty: "not-accepted",
            });
        }

        const sender = message.sender || {
            email: process.env.SES_FROM_EMAIL || process.env.FROM_EMAIL || DEFAULT_FROM_EMAIL,
            name: process.env.SES_FROM_NAME || process.env.FROM_NAME || DEFAULT_FROM_NAME,
        };
        const recipientNamePolicy = message.recipientNamePolicy || "default";
        let messageBytes = Buffer.byteLength(message.subject, "utf8")
            + Buffer.byteLength(message.htmlContent || "", "utf8")
            + Buffer.byteLength(message.textContent || "", "utf8")
            + MIME_PART_OVERHEAD_BYTES;
        if (messageBytes > MAX_SES_MESSAGE_BYTES) {
            throw validationError("Email message exceeds the SES-safe 35 MiB size limit");
        }
        const attachments = message.attachments?.map((attachment) => {
            const filename = sanitizeFilename(attachment.name);
            const content = decodeBase64(attachment.content, filename);
            messageBytes += base64Size(content.byteLength) + MIME_PART_OVERHEAD_BYTES;
            if (messageBytes > MAX_SES_MESSAGE_BYTES) {
                throw validationError("Email message exceeds the SES-safe 35 MiB size limit");
            }
            return {
                FileName: filename,
                ContentType: inferContentType(filename, attachment.contentType),
                ContentDisposition: "ATTACHMENT" as const,
                RawContent: content,
                ContentTransferEncoding: "BASE64" as const,
            };
        });
        const input: SendEmailCommandInput = {
            FromEmailAddress: toAddress(sender),
            Destination: {
                ToAddresses: message.to.map((recipient) => toRecipientAddress(recipient, recipientNamePolicy)),
                ...(message.cc?.length ? { CcAddresses: message.cc.map((recipient) => toRecipientAddress(recipient, recipientNamePolicy)) } : {}),
                ...(message.bcc?.length ? { BccAddresses: message.bcc.map((recipient) => toRecipientAddress(recipient, recipientNamePolicy)) } : {}),
            },
            ReplyToAddresses: message.replyTo?.length
                ? message.replyTo.map((recipient) => toRecipientAddress(recipient, recipientNamePolicy))
                : undefined,
            ConfigurationSetName: configurationSet,
            EmailTags: message.tags?.map(toTag),
            Content: {
                Simple: {
                    Subject: { Data: message.subject, Charset: "UTF-8" },
                    Body: {
                        ...(message.htmlContent ? { Html: { Data: message.htmlContent, Charset: "UTF-8" } } : {}),
                        ...(message.textContent ? { Text: { Data: message.textContent, Charset: "UTF-8" } } : {}),
                    },
                    ...(attachments?.length ? {
                        Attachments: attachments,
                    } : {}),
                },
            },
        };

        try {
            const raw = await this.client.send(new SendEmailCommand(input));
            return { provider: "ses", messageId: raw.MessageId || null, raw };
        } catch (error) {
            const code = awsErrorCode(error);
            const httpStatus = awsHttpStatus(error);
            throw new EmailProviderError("ses", code, `SES send failed: ${messageError(error)}`, error, {
                httpStatus,
                deliveryCertainty: sesDeliveryCertainty(code, httpStatus),
            });
        }
    }
}
