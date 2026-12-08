import { NextResponse } from "next/server";
import { query } from "@/lib/db";
import { blocklistListmonkSubscriber } from "@/lib/listmonk";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function POST(req: Request) {
    try {
        const body = await req.json();

        const email = (body.email ?? "").toString().trim().toLowerCase();
        const reason = (body.reason ?? "").toString().trim();

        if (!email || !EMAIL_RE.test(email)) {
            return NextResponse.json(
                { error: "Please provide a valid email address." },
                { status: 400 }
            );
        }

        if (!reason) {
            return NextResponse.json(
                { error: "Please select an unsubscribe reason." },
                { status: 400 }
            );
        }

        // Persist suppression before the provider call. A provider outage must
        // never leave queued local briefings eligible after an unsubscribe.
        await query(`UPDATE users SET content_digest_opted_out = true, updated_at = NOW() WHERE LOWER(email) = $1`, [email]);
        await query(`UPDATE subscribe_letterbox SET content_digest_opted_out = true, updated_at = NOW() WHERE LOWER(email) = $1`, [email]);

        try {
            await blocklistListmonkSubscriber(email);
        } catch (listmonkErr) {
            // Local suppression is authoritative. A Listmonk outage must not
            // undo it or fail the unsubscribe confirmation.
            console.warn("[unsubscribe] Listmonk blocklist failed (non-blocking):", listmonkErr instanceof Error ? listmonkErr.name : "unknown_error");
        }

        return NextResponse.json({
            success: true,
            message: "You have been successfully unsubscribed.",
        });
    } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);

        console.error("Unsubscribe API error:", message);

        return NextResponse.json(
            { error: "Something went wrong. Please try again later." },
            { status: 500 }
        );
    }
}
