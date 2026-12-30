import { NextResponse } from "next/server";
import { NO_CACHE_HEADERS } from "@/lib/api/no-cache";

// An email alone cannot authorize a Clerk sign-in ticket.
export async function POST() {
    return NextResponse.json(
        { error: "Please complete email verification through the sign-in form." },
        { status: 410, headers: NO_CACHE_HEADERS }
    );
}
