import { auth, clerkClient } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";
import { updateUserProfile } from "@/lib/queries/users";
import { getFullUserProfile } from "@/lib/getFullUserProfile";
import {
    blocklistListmonkSubscriber,
    refreshNewsletterOnlyProfileInListmonk,
    syncRegisteredUserToListmonk,
} from "@/lib/listmonk";

/**
 * POST /api/user/update-profile
 * Updates user profile fields and optionally industry/community selections.
 */
export async function POST(req: Request) {
    try {
        const { userId } = await auth();
        if (!userId) {
            return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        }

        const body = await req.json();

        await updateUserProfile({
            clerkId: userId,
            firstName: body.firstName,
            lastName: body.lastName,
            phone: body.phone,
            country: body.country,
            state: body.state,
            jobTitle: body.jobTitle,
            organization: body.organization,
            industryId: body.industryId,
            subIndustryId: body.subIndustryId,
            communitySelections: body.communitySelections,
            preferredFrequency: body.preferredFrequency,
            preferredFormats: body.preferredFormats,
            contentDigestOptedOut: body.contentDigestOptedOut,
        });

        // Sync name changes back to Clerk so session data stays in sync
        if (body.firstName || body.lastName) {
            try {
                const updateData: Record<string, string> = {};
                if (body.firstName) updateData.firstName = body.firstName;
                if (body.lastName) updateData.lastName = body.lastName;
                await (await clerkClient()).users.updateUser(userId, updateData);
                console.log("✅ Clerk user name synced:", updateData);
            } catch (clerkErr) {
                console.error("❌ Clerk name sync failed (non-fatal):", clerkErr);
            }
        }

        // Sync updated profile to Listmonk
        try {
            const fullUser = await getFullUserProfile(userId);
            if (fullUser) {
                try {
                    if (fullUser.content_digest_opted_out === true) {
                        if (fullUser.email) {
                            await blocklistListmonkSubscriber(fullUser.email);
                        }
                    } else {
                        const registeredSync = await syncRegisteredUserToListmonk(fullUser);
                        // A profile edit may belong to an existing newsletter-only
                        // contact. Refresh that record only when it did not meet
                        // the registered-user eligibility gate.
                        if (registeredSync === "skipped_ineligible") {
                            await refreshNewsletterOnlyProfileInListmonk(fullUser);
                        }
                    }
                } catch (listmonkErr) {
                    console.warn("[UPDATE_PROFILE] Listmonk sync failed (non-fatal):", listmonkErr instanceof Error ? listmonkErr.name : "unknown_error");
                }
            }
        } catch (profileErr) {
            console.error("[UPDATE_PROFILE] Failed to load profile for Listmonk sync:", profileErr);
        }

        return NextResponse.json({ success: true });
    } catch (error) {
        console.error("[UPDATE_PROFILE]", error);
        return NextResponse.json(
            { error: "Internal server error" },
            { status: 500 }
        );
    }
}
