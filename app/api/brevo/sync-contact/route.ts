import { NextRequest, NextResponse } from "next/server";
import { syncVerifiedUserToBrevo, VerifiedUserBrevoPayload } from "@/lib/brevoSync";
import { logEvent } from "@/lib/system-logger";

const INTERNAL_SECRET = process.env.ZOHO_WEBHOOK_SECRET || "";

/**
 * POST /api/brevo/sync-contact
 *
 * Syncs a verified user to Brevo contacts list.
 * Includes membership_id as a Brevo contact attribute.
 *
 * Body: {
 *   email, name?, phone?, company?, membershipId?, source?,
 *   secret: string
 * }
 */
export async function POST(req: NextRequest) {
    try {
        const body = await req.json();

        if (!INTERNAL_SECRET || body.secret !== INTERNAL_SECRET) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const { email, name, phone, company, membershipId, source } = body;

        if (!email) {
            return NextResponse.json({ error: "email is required" }, { status: 400 });
        }

        const payload: VerifiedUserBrevoPayload = {
            email,
            name,
            phone,
            company,
            membershipId,
            source,
        };

        const status = await syncVerifiedUserToBrevo(payload);
        await logEvent("LISTMONK_CONTACT_SYNC", email, "Contact sync status: " + status);
        return NextResponse.json({ success: status !== "disabled", provider: "listmonk", status });
    } catch (error: any) {
        await logEvent("LISTMONK_SYNC_FAILED", "", `Listmonk sync failed: ${error.message}`);
        console.error("[BREVO_SYNC] Error:", error);
        return NextResponse.json(
            { error: "Failed to sync contact to Listmonk", details: error.message },
            { status: 500 }
        );
    }
}
