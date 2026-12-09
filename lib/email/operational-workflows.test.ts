import assert from "node:assert/strict";
import test from "node:test";
import { emailService } from "./index";
import type { EmailMessage, EmailSendResult } from "./types";
import {
    sendEnergJobApplicationApplicantEmail,
    sendEnergJobApplicationRecruiterEmail,
    sendMarketplaceEnquiryAdminNotification,
    sendMarketplaceEnquiryUserConfirmation,
    sendPortalAccessEmail,
    sendResourceReadyEmail,
} from "../email";

const originalSend = emailService.send.bind(emailService);
const originalProvider = process.env.EMAIL_PROVIDER;
test.afterEach(() => {
    emailService.send = originalSend;
    if (originalProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalProvider;
});

test("portal, resource, EnergJob, and marketplace helpers use the central transactional sender", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    const messages: EmailMessage[] = [];
    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => { messages.push(message); return { provider: "ses", messageId: "mock", raw: {} }; };
    await sendPortalAccessEmail("member@example.test", "Asha", "https://local.test/access?token=test");
    await sendResourceReadyEmail({ to: "member@example.test", toName: "Asha", resourceTitle: "Grid report", resourceType: "Report", resourceUrl: "https://local.test/resource", attachment: { name: "report.pdf", content: "cGRm" } });
    const job = { applicantEmail: "applicant@example.test", applicantName: "Asha", companyName: "Example", jobTitle: "Analyst", jobUrl: "https://local.test/job", recruiterEmail: "recruiter@example.test", recruiterName: "Ravi" };
    await sendEnergJobApplicationApplicantEmail(job);
    await sendEnergJobApplicationRecruiterEmail(job);
    const enquiry = { name: "Asha", company: "Example", email: "member@example.test", phone: null, message: "Please list us", targetType: "company", targetName: "Example", targetId: "1" };
    await sendMarketplaceEnquiryAdminNotification(enquiry);
    await sendMarketplaceEnquiryUserConfirmation(enquiry);
    assert.equal(messages.length, 6);
    assert.equal(messages[0].subject, "Your ENERGDive Portal Access is Ready");
    assert.deepEqual(messages[1].tags, ["resource-download", "resource"]);
    assert.equal(messages[1].attachments?.[0].name, "report.pdf");
    assert.equal(messages[2].subject, "Application received for Analyst");
    assert.equal(messages[3].subject, "New application for Analyst");
    assert.match(messages[4].subject || "", /New Marketplace Listing Inquiry/);
    assert.match(messages[5].subject || "", /Listing Inquiry Has Been Received/);
});
