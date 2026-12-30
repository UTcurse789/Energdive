import { NextResponse } from "next/server";
import { NO_CACHE_HEADERS } from "@/lib/api/no-cache";

// Historical bulk importer retired. CRM is synchronized from authoritative
// registrations; no unauthenticated endpoint can push arbitrary old contacts.
export async function GET() {
    return NextResponse.json({ error: "Legacy Brevo import retired." }, { status: 410, headers: NO_CACHE_HEADERS });
}
