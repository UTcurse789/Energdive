import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { issueEmailOtp, OtpRateLimitError } from "@/lib/scoped-email-otp";
import { emailService } from "@/lib/email/index";
import { EmailProviderError } from "@/lib/email/index";

const FROM_EMAIL =
    process.env.SES_FROM_EMAIL ||
    process.env.FROM_EMAIL ||
    "no-reply@info.energdive.com";
const FROM_NAME =
    process.env.SES_FROM_NAME || process.env.FROM_NAME || "ENERGDIVE";

/**
 * POST /api/auth/email-otp-send
 *
 * Sends an OTP to the user's email for verification during onboarding Step 2.
 * Uses the configured transactional email provider (AWS SES).
 *
 * Body: { email: string }
 */
export async function POST(req: Request) {
    try {
        const { userId } = await auth();
        if (!userId) {
            return NextResponse.json(
                { error: "Unauthorized" },
                { status: 401 }
            );
        }

        const { email } = await req.json();

        if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || email.trim().length > 254) {
            return NextResponse.json(
                { error: "Valid email is required" },
                { status: 400 }
            );
        }

        const normalizedEmail = email.trim().toLowerCase();

        // Reject dummy emails
        if (normalizedEmail.endsWith("@phone.energdive.com")) {
            return NextResponse.json(
                { error: "Please provide a real email address" },
                { status: 400 }
            );
        }

        // Generate OTP and store it keyed by email
        const otp = await issueEmailOtp(`onboarding:${userId}`, normalizedEmail);

        console.log(`[EMAIL_OTP] Sending verification OTP to: ${normalizedEmail}`);

        // Send via AWS SES transactional email
        const appUrl = process.env.NEXT_PUBLIC_APP_URL || "https://www.energdive.com";
        const logoUrl = `${appUrl}/logo2-removebg-preview.png`;

        const htmlContent = `
<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Email Verification OTP</title>
</head>
<body style="margin:0;padding:0;background-color:#0B0F19;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
    <table width="100%" cellpadding="0" cellspacing="0" style="background-color:#0B0F19;padding:40px 20px;">
        <tr>
            <td align="center">
                <table width="600" cellpadding="0" cellspacing="0" style="background-color:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.3);">
                    <tr>
                        <td style="background:#0a2e1f;padding:40px 40px 32px;text-align:center;border-bottom:4px solid #09B697;">
                            <img src="${logoUrl}" alt="EnergDive Logo" width="180" style="display:block;margin:0 auto;max-width:200px;height:auto;" />
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:48px 40px;">
                            <h2 style="margin:0 0 16px;color:#111827;font-size:24px;font-weight:800;">
                                Verify Your Email
                            </h2>
                            <p style="margin:0 0 24px;color:#4B5563;font-size:16px;line-height:1.7;">
                                Use the verification code below to complete your EnergClub registration.
                            </p>
                            <div style="background-color:#F0FDF9;border:2px solid #09B697;border-radius:12px;padding:32px;text-align:center;margin-bottom:24px;">
                                <p style="margin:0 0 8px;color:#6B7280;font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:2px;">
                                    Your Verification Code
                                </p>
                                <p style="margin:0;font-size:36px;font-weight:800;letter-spacing:8px;color:#09B697;font-family:monospace;">
                                    ${otp}
                                </p>
                            </div>
                            <p style="margin:0;color:#9CA3AF;font-size:13px;line-height:1.6;">
                                This code is valid for <strong>5 minutes</strong>. If you did not request this, please ignore this email.
                            </p>
                        </td>
                    </tr>
                    <tr>
                        <td style="background-color:#F9FAFB;padding:24px 40px;text-align:center;border-top:1px solid #F3F4F6;">
                            <p style="margin:0;color:#9CA3AF;font-size:11px;">
                                &copy; ${new Date().getFullYear()} ENERGDIVE. All rights reserved.
                            </p>
                        </td>
                    </tr>
                </table>
            </td>
        </tr>
    </table>
</body>
</html>`;

        try {
            await emailService.send({
                sender: { name: FROM_NAME, email: FROM_EMAIL },
                to: [{ email: normalizedEmail }],
                subject: `${otp} — Your EnergDive Verification Code`,
                htmlContent,
                recipientNamePolicy: "omit-when-absent",
                successResponseMode: "accept-any-success",
            });
        } catch (emailError: unknown) {
            if (emailError instanceof EmailProviderError) {
                console.error("[EMAIL_OTP] Email provider error", {
                    provider: emailError.provider,
                    code: emailError.code,
                    httpStatus: emailError.httpStatus,
                    deliveryCertainty: emailError.deliveryCertainty,
                });
            } else {
                throw emailError;
            }
            return NextResponse.json({ error: "Failed to send verification email" }, { status: 500 });
        }

        console.log(`[EMAIL_OTP] OTP sent successfully to: ${normalizedEmail}`);

        return NextResponse.json({ success: true });
    } catch (error: unknown) {
        if (error instanceof OtpRateLimitError) return NextResponse.json({ error: error.message }, { status: 429 });
        console.error("[EMAIL_OTP] Request failed: unknown_error");
        const message = typeof error === "object" && error && "message" in error && typeof error.message === "string"
            ? error.message
            : "Internal server error";
        return NextResponse.json(
            { error: message },
            { status: 500 }
        );
    }
}
