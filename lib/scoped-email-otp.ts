import { createHash, randomInt } from "node:crypto";
import { getClient } from "@/lib/db";

export class OtpRateLimitError extends Error {
    constructor() { super("Too many OTP requests. Please try again later."); }
}
function scopeKey(purpose: string, email: string) {
    return "ses-otp:" + createHash("sha256").update(JSON.stringify([purpose, email.trim().toLowerCase()])).digest("hex");
}

/** Persist SES OTPs across server workers and restarts, isolated by purpose and identity. */
export async function issueEmailOtp(purpose: string, email: string): Promise<string> {
    const key = scopeKey(purpose, email);
    const client = await getClient();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        const recent = await client.query("SELECT COUNT(*) AS count FROM otp_codes WHERE email = $1 AND created_at > NOW() - INTERVAL '1 hour'", [key]);
        if (Number(recent.rows[0]?.count || 0) >= 5) throw new OtpRateLimitError();
        await client.query("UPDATE otp_codes SET used = true WHERE email = $1 AND used = false", [key]);
        const otp = randomInt(1000, 10000).toString();
        await client.query("INSERT INTO otp_codes (email, otp, expires_at, attempts, used, created_at) VALUES ($1, $2, NOW() + INTERVAL '5 minutes', 0, false, NOW())", [key, otp]);
        await client.query("COMMIT");
        return otp;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}

export async function consumeEmailOtp(purpose: string, email: string, otp: unknown): Promise<boolean> {
    if (typeof otp !== "string" || !/^\d{4}$/.test(otp)) return false;
    const key = scopeKey(purpose, email);
    const client = await getClient();
    try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
        const result = await client.query(
            "UPDATE otp_codes SET attempts = attempts + 1, used = (otp = $2 OR attempts + 1 >= 5) WHERE id = (SELECT id FROM otp_codes WHERE email = $1 AND used = false ORDER BY id DESC LIMIT 1) AND used = false AND expires_at > NOW() AND attempts < 5 RETURNING otp = $2 AS matched",
            [key, otp]
        );
        await client.query("COMMIT");
        return result.rows[0]?.matched === true;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}
