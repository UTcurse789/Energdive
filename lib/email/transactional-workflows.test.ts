import assert from "node:assert/strict";
import test from "node:test";
import { emailService } from "./index";
import type { EmailMessage, EmailSendResult } from "./types";
import {
    sendAbstractAcceptedEmail,
    sendAbstractRejectedEmail,
    sendAbstractSubmissionAdminNotification,
    sendAbstractSubmissionAuthorConfirmation,
    sendFinalPaperAcceptedEmail,
    sendFinalPaperRejectedEmail,
    sendFinalPaperSubmissionEmail,
    sendMembershipWelcomeCardEmail,
    sendPaperPublishedEmail,
    sendWelcomeEmail,
} from "../email";

const originalSend = emailService.send.bind(emailService);
const originalProvider = process.env.EMAIL_PROVIDER;

test.afterEach(() => {
    emailService.send = originalSend;
    if (originalProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalProvider;
});

test("membership welcome and card emails retain their central message contract", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const messages: EmailMessage[] = [];
    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => {
        messages.push(message);
        return { provider: "ses", messageId: `ses-${messages.length}`, raw: {} };
    };

    await sendWelcomeEmail("member@example.test", "Asha", "weekly", ["news", "reports"]);
    await sendMembershipWelcomeCardEmail("member@example.test", "Asha Member", "ENCL-STN-123", {
        company: "Example Energy",
        community: "Solar",
        joinedAt: "2026-12-02T00:00:00.000Z",
        accessToken: "safe-test-token",
    });

    assert.equal(messages.length, 2);
    assert.equal(messages[0].subject, "Welcome to ENERGDIVE!");
    assert.deepEqual(messages[0].to, [{ email: "member@example.test", name: "Asha" }]);
    assert.match(messages[0].htmlContent || "", /Welcome aboard, Asha!/);

    assert.equal(messages[1].subject, "Welcome to ENERGClub — Your Membership ID: ENCL-STN-123");
    assert.deepEqual(messages[1].to, [{ email: "member@example.test", name: "Asha Member" }]);
    assert.match(messages[1].htmlContent || "", /ENCL-STN-123/);
    assert.match(messages[1].htmlContent || "", /membership-access\?token=safe-test-token/);
    assert.equal(messages[1].attachments?.length, 1);
    assert.equal(messages[1].attachments[0].name, "EnergClub-Membership-ENCL-STN-123.pdf");
    assert.ok(Buffer.from(messages[1].attachments[0].content, "base64").subarray(0, 4).equals(Buffer.from("%PDF")));
});

test("paper and abstract helpers preserve recipients, subjects, tags, and admin PDF-link behavior", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const messages: EmailMessage[] = [];
    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => {
        messages.push(message);
        return { provider: "ses", messageId: `ses-${messages.length}`, raw: {} };
    };

    await sendAbstractSubmissionAdminNotification({
        title: "Grid resilience", authorName: "Asha", authorEmail: "author@example.test",
        abstractText: "A concise abstract", pdfFileName: "abstract.pdf", pdfUrl: "https://cdn.example.test/abstract.pdf",
    });
    await sendAbstractSubmissionAuthorConfirmation("author@example.test", "Asha", "Grid resilience");
    await sendAbstractAcceptedEmail("author@example.test", "Asha", "Grid resilience");
    await sendAbstractRejectedEmail("author@example.test", "Asha", "Grid resilience");
    await sendPaperPublishedEmail("author@example.test", "Asha", "Grid resilience");
    await sendFinalPaperSubmissionEmail("author@example.test", "Asha", "Grid resilience");
    await sendFinalPaperAcceptedEmail("author@example.test", "Asha", "Grid resilience");
    await sendFinalPaperRejectedEmail("author@example.test", "Asha", "Grid resilience");

    assert.equal(messages.length, 9, "the admin helper sends one message to each configured recipient");
    assert.deepEqual(messages.slice(0, 2).map((message) => message.to[0].email), ["Kunal@itenmedia.in", "mrinmoy@energdive.com"]);
    assert.equal(messages[0].subject, "New Abstract Submission: Grid resilience");
    assert.match(messages[0].htmlContent || "", /https:\/\/cdn\.example\.test\/abstract\.pdf/);
    assert.equal(messages[0].attachments, undefined, "the active URL path does not attach the submitted file");
    assert.deepEqual(messages[0].tags, ["abstract-submission", "admin-notification"]);

    const expectedSubjects = [
        "Abstract Submission Received: Grid resilience",
        "Your abstract submission has been accepted! — Grid resilience",
        "Update on your abstract submission — Grid resilience",
        "Your paper has been published! — Grid resilience",
        "Final Paper Submission Received — Grid resilience",
        "Your final paper has been accepted! — Grid resilience",
        "Update on your final paper — Grid resilience",
    ];
    assert.deepEqual(messages.slice(2).map((message) => message.subject), expectedSubjects);
    for (const message of messages.slice(2)) {
        assert.deepEqual(message.to, [{ email: "author@example.test", name: "Asha" }]);
        assert.match(message.htmlContent || "", /Grid resilience/);
    }
    assert.deepEqual(messages[2].tags, ["abstract-submission", "author-confirmation"]);
});
