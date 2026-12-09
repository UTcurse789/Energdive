import assert from "node:assert/strict";
import test from "node:test";
import { emailService } from "./email/index";
import type { EmailMessage, EmailSendResult } from "./email/types";
import { getReminderSendWindowStatus, sendReminderEmail } from "./reminder-emails";

const originalSend = emailService.send.bind(emailService);
const originalDate = globalThis.Date;
const originalProvider = process.env.EMAIL_PROVIDER;

function useFixedNow(iso: string) {
    const fixed = new originalDate(iso).getTime();
    class FixedDate extends originalDate {
        constructor() {
            super(fixed);
        }
        static now() { return fixed; }
    }
    globalThis.Date = FixedDate as unknown as DateConstructor;
}

test.afterEach(() => {
    emailService.send = originalSend;
    globalThis.Date = originalDate;
    if (originalProvider === undefined) delete process.env.EMAIL_PROVIDER;
    else process.env.EMAIL_PROVIDER = originalProvider;
});

test("uses the SES-selected central service for all four reminder templates", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    // 10:30 IST: inside the production 06:00–19:00 send window.
    useFixedNow("2026-12-02T05:00:00.000Z");
    const messages: EmailMessage[] = [];
    emailService.send = async (message: EmailMessage): Promise<EmailSendResult> => {
        messages.push(message);
        return { provider: "ses", messageId: `ses-${messages.length}`, raw: {} };
    };

    const expectedSubjects = [
        "Your ENERGClub portal is waiting 🔓",
        "Just 30 seconds to activate your membership ⏱️",
        "Here's what you're missing at ENERGClub",
        "500+ energy professionals already joined — you?",
    ];

    for (const reminderNumber of [1, 2, 3, 4]) {
        assert.equal(await sendReminderEmail({
            to: "member@example.test",
            firstName: "Asha",
            magicLink: `https://local.test/verify?step=${reminderNumber}`,
            declineLink: `https://local.test/decline?step=${reminderNumber}`,
            reminderNumber,
        }), true);
    }

    assert.equal(messages.length, 4);
    for (const [index, message] of messages.entries()) {
        assert.equal(message.subject, expectedSubjects[index]);
        assert.deepEqual(message.sender, { name: "ENERGDIVE", email: "no-reply@info.energdive.com" });
        assert.deepEqual(message.to, [{ email: "member@example.test", name: "Asha" }]);
        assert.equal(message.successResponseMode, "accept-any-success");
        assert.match(message.htmlContent || "", new RegExp(`verify\\?step=${index + 1}`));
        assert.match(message.htmlContent || "", new RegExp(`decline\\?step=${index + 1}`));
    }
});

test("keeps invalid reminder numbers and the IST send window as no-send paths", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    let sends = 0;
    emailService.send = async (): Promise<EmailSendResult> => {
        sends++;
        return { provider: "ses", messageId: "unexpected", raw: {} };
    };

    useFixedNow("2026-12-02T05:00:00.000Z");
    assert.equal(await sendReminderEmail({
        to: "member@example.test", firstName: "Asha", magicLink: "https://local.test/verify",
        declineLink: "https://local.test/decline", reminderNumber: 5,
    }), false);

    // 01:30 IST is outside the permitted production window.
    useFixedNow("2026-12-01T20:00:00.000Z");
    assert.equal(getReminderSendWindowStatus().allowed, false);
    assert.equal(await sendReminderEmail({
        to: "member@example.test", firstName: "Asha", magicLink: "https://local.test/verify",
        declineLink: "https://local.test/decline", reminderNumber: 1,
    }), false);
    assert.equal(sends, 0);
});

test("propagates provider failures so the cron processor can avoid its counter update", async () => {
    process.env.EMAIL_PROVIDER = "ses";
    useFixedNow("2026-12-02T05:00:00.000Z");
    emailService.send = async (): Promise<EmailSendResult> => { throw new Error("mock SES rejection"); };

    await assert.rejects(
        sendReminderEmail({
            to: "member@example.test", firstName: "Asha", magicLink: "https://local.test/verify",
            declineLink: "https://local.test/decline", reminderNumber: 1,
        }),
        /mock SES rejection/
    );
});
