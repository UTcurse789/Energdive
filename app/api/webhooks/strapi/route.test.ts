import assert from "node:assert/strict";
import test from "node:test";
import type { NextRequest } from "next/server";
import { emailService } from "@/lib/email/index";
import type { EmailMessage, EmailSendResult } from "@/lib/email/types";
import { POST } from "./route";

const originalSend = emailService.send.bind(emailService);
const originalProvider = process.env.EMAIL_PROVIDER;

function webhookRequest(model: string, entry: Record<string, unknown>) {
    return new Request("http://localhost/api/webhooks/strapi", {
        method: "POST",
        headers: { "content-type": "application/json", "x-strapi-event": "entry.update" },
        body: JSON.stringify({ model, entry }),
    }) as unknown as NextRequest;
}

test.afterEach(() => {
    emailService.send = originalSend;
    if (originalProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalProvider;
});

test("dispatches accepted, rejected, published, and final-paper status notifications through SES-selected email service", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const messages: EmailMessage[] = [];
    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => {
        messages.push(message);
        return { provider: "ses", messageId: `ses-${messages.length}`, raw: {} };
    };

    const cases = [
        ["api::paper-submission.paper-submission", { paper_status: "accepted" }, "Your abstract submission has been accepted! — Grid resilience"],
        ["api::paper-submission.paper-submission", { paper_status: "rejected" }, "Update on your abstract submission — Grid resilience"],
        ["api::paper-submission.paper-submission", { paper_status: "published" }, "Your paper has been published! — Grid resilience"],
        ["api::final-paper-submission.final-paper-submission", { final_status: "accepted" }, "Your final paper has been accepted! — Grid resilience"],
        ["api::final-paper-submission.final-paper-submission", { final_status: "rejected" }, "Update on your final paper — Grid resilience"],
    ] as const;

    for (const [model, status, subject] of cases) {
        const response = await POST(webhookRequest(model, {
            author_email: "author@example.test",
            author_name: "Asha",
            title: "Grid resilience",
            ...status,
        }));
        assert.equal(response.status, 200);
        assert.equal(messages.at(-1)?.subject, subject);
        assert.deepEqual(messages.at(-1)?.to, [{ email: "author@example.test", name: "Asha" }]);
    }
    assert.equal(messages.length, 5);
});

test("retains webhook HTTP 500 behavior when the transactional provider rejects a status notification", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    emailService.send = async (): Promise<EmailSendResult> => { throw new Error("mock SES rejection"); };

    const response = await POST(webhookRequest("api::paper-submission.paper-submission", {
        author_email: "author@example.test",
        author_name: "Asha",
        title: "Grid resilience",
        paper_status: "accepted",
    }));
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "Internal server error" });
});
