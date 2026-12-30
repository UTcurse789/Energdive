import { NextResponse } from "next/server";
import { consumeEmailOtp } from "@/lib/scoped-email-otp";
import { clerkClient } from "@clerk/nextjs/server";
import { getUserByInternalId, writePendingCommunities } from "@/lib/queries/users";
import { syncVerifiedUserToBrevo } from "@/lib/brevoSync";
import { getFullUserProfile } from "@/lib/getFullUserProfile";
import { upsertZohoLead, createZohoLead, generateCommunityPortal } from "@/lib/zoho-leads";
import { query } from "@/lib/db";
import { logEvent } from "@/lib/system-logger";

/**
 * POST /api/auth/magic-otp-verify
 *
 * Step 2 of the Portal-Access flow (Magic Link → Email OTP).
 * Called from /verify-access after the user enters their OTP.
 *
 * On success:
 *   1. Verifies a database-backed OTP scoped to the email address.
 *   2. Marks the user as verified in the DB (verification_status = 'verified').
 *      This triggers the DB trigger that auto-assigns membership_id.
 *   3. Creates a Clerk sign-in ticket so the browser can establish a session.
 *   4. Syncs the fully-enriched user profile to Brevo (Community, Sub-Community,
 *      Phone, Job Title, Industry, Membership ID, etc.).
 *   5. Updates the existing Zoho CRM lead (created by the form) with the enriched
 *      community and profile data.
 *
 * Body: { email: string, otp: string, userId: number }
 */
export async function POST(req: Request) {
    const requestId = Math.random().toString(36).slice(2, 8);
    const log = (msg: string) => console.log(`[MAGIC-OTP-VERIFY:${requestId}] ${msg}`);

    try {
        const { 
            email, 
            otp, 
            userId,
            utm_source,
            utm_medium,
            utm_campaign,
            utm_term,
            utm_content
        } = await req.json();

        if (typeof email !== "string" || typeof otp !== "string" || !Number.isSafeInteger(Number(userId)) || Number(userId) <= 0) {
            return NextResponse.json({ error: "Invalid verification request" }, { status: 400 });
        }

        const normalizedEmail = email.trim().toLowerCase();
        const user = await getUserByInternalId(Number(userId));
        if (!user || !user.clerk_id || user.email.trim().toLowerCase() !== normalizedEmail) {
            return NextResponse.json({ error: "Invalid verification request" }, { status: 400 });
        }

        // Only the verified recipient's Clerk account can receive a ticket.
        if (!await consumeEmailOtp("magic-login", normalizedEmail, otp)) {
            return NextResponse.json({ error: "Invalid or expired OTP. Please request a new code." }, { status: 400 });
        }
        const client = await clerkClient();
        const clerkUser = await client.users.getUser(user.clerk_id);
        if (!clerkUser.emailAddresses.some(address => address.emailAddress.trim().toLowerCase() === normalizedEmail)) {
            return NextResponse.json({ error: "Unable to verify this account" }, { status: 409 });
        }

        // ── Step 3: Mark user as verified in DB ───────────────────────────────
        // This is the gating event. The DB trigger (trg_assign_membership_id)
        // fires on this UPDATE and auto-assigns the ENCL-STN-xxx membership_id
        // when verification_status transitions to 'verified'.
        await query(
            `UPDATE users
             SET verification_status = 'verified',
                 email_verified      = true,
                 updated_at          = NOW(),
                 utm_source          = COALESCE(utm_source, $2),
                 utm_medium          = COALESCE(utm_medium, $3),
                 utm_campaign        = COALESCE(utm_campaign, $4),
                 utm_term            = COALESCE(utm_term, $5),
                 utm_content         = COALESCE(utm_content, $6)
             WHERE id = $1
               AND (verification_status IS NULL OR verification_status <> 'verified')`,
            [userId, utm_source, utm_medium, utm_campaign, utm_term, utm_content]
        );

        log(`User marked as verified in DB: id=${userId}`);

        // ── Step 3.5: Write communities from pending_verifications ────────────
        // Zoho Form webhook users have their communities stored in pending_verifications
        // (as JSONB). Now that they are verified, we write those to user_communities
        // so the dashboard / getFullUserProfile can read them.
        await writePendingCommunities(userId, normalizedEmail);
        log(`Wrote pending communities for id=${userId}`);

        // ── Step 3.6: Transfer phone + community_portal from pending_verifications ─
        // The Zoho Form webhook stores the phone and raw community_portal pairs
        // in pending_verifications. Transfer phone to users table so Brevo gets it.
        // Keep community_portal for CRM lead creation (to avoid cartesian product).
        let pvCommunityPortal: string | null = null;
        try {
            const pvData = await query(
                `SELECT phone, community_portal, source FROM pending_verifications
                 WHERE email = $1
                 ORDER BY updated_at DESC LIMIT 1`,
                [normalizedEmail]
            );
            if (pvData.rows.length > 0) {
                const pvPhone = pvData.rows[0].phone;
                pvCommunityPortal = pvData.rows[0].community_portal || null;

                if (pvPhone && pvPhone.trim() !== '') {
                    await query(
                        `UPDATE users SET phone = COALESCE(phone, $2), updated_at = NOW()
                         WHERE id = $1 AND (phone IS NULL OR phone = '')`,
                        [userId, pvPhone.trim()]
                    );
                    log(`Phone transferred from pending_verifications: ${pvPhone}`);
                }
                if (pvCommunityPortal) {
                    log(`Community portal from pending_verifications: ${pvCommunityPortal}`);
                }
            } else {
                // If it's a CRM-provisioned lead, they don't have a pending_verifications row.
                // Their community_portal (if any) might just be generated from user_communities later.
                log(`No pending_verifications row found for ${normalizedEmail} (likely CRM-provisioned lead)`);
            }
        } catch (phoneErr: any) {
            console.warn(`[MAGIC-OTP-VERIFY] Phone/community_portal transfer failed (non-fatal): ${phoneErr.message}`);
        }

        // ── Step 3.7: Transfer crm_lead_id from pending_verifications ────────
        try {
            const pvCrm = await query(
                `SELECT crm_lead_id FROM pending_verifications
                 WHERE email = $1 AND crm_lead_id IS NOT NULL AND crm_lead_id <> ''
                 ORDER BY updated_at DESC LIMIT 1`,
                [normalizedEmail]
            );
            if (pvCrm.rows.length > 0 && pvCrm.rows[0].crm_lead_id) {
                await query(
                    `UPDATE users SET crm_lead_id = COALESCE(crm_lead_id, $2), updated_at = NOW()
                     WHERE id = $1 AND (crm_lead_id IS NULL OR crm_lead_id = '')`,
                    [userId, pvCrm.rows[0].crm_lead_id]
                );
                log(`CRM Lead ID transferred from pending_verifications: ${pvCrm.rows[0].crm_lead_id}`);
            }
        } catch (crmErr: any) {
            console.warn(`[MAGIC-OTP-VERIFY] crm_lead_id transfer failed (non-fatal): ${crmErr.message}`);
        }

        // ── Step 3.8: Transfer UTMs from pending_verifications (Zoho Form Webhook)
        let finalUtmSource = utm_source;
        let finalUtmMedium = utm_medium;
        let finalUtmCampaign = utm_campaign;
        let finalUtmTerm = utm_term;
        let finalUtmContent = utm_content;

        try {
            const pvUtms = await query(
                `SELECT utm_source, utm_medium, utm_campaign, utm_term, utm_content 
                 FROM pending_verifications
                 WHERE email = $1
                 ORDER BY updated_at DESC LIMIT 1`,
                [normalizedEmail]
            );
            if (pvUtms.rows.length > 0) {
                const row = pvUtms.rows[0];
                finalUtmSource = row.utm_source || utm_source;
                finalUtmMedium = row.utm_medium || utm_medium;
                finalUtmCampaign = row.utm_campaign || utm_campaign;
                finalUtmTerm = row.utm_term || utm_term;
                finalUtmContent = row.utm_content || utm_content;

                // Update users row with webhook UTMs if present
                await query(
                    `UPDATE users SET
                        utm_source = COALESCE(utm_source, $2),
                        utm_medium = COALESCE(utm_medium, $3),
                        utm_campaign = COALESCE(utm_campaign, $4),
                        utm_term = COALESCE(utm_term, $5),
                        utm_content = COALESCE(utm_content, $6),
                        updated_at = NOW()
                     WHERE id = $1`,
                    [userId, finalUtmSource, finalUtmMedium, finalUtmCampaign, finalUtmTerm, finalUtmContent]
                );
            }
        } catch (utmErr: any) {
            console.warn(`[MAGIC-OTP-VERIFY] UTM transfer failed (non-fatal): ${utmErr.message}`);
        }

        await logEvent(
            "USER_VERIFIED",
            normalizedEmail,
            `Email OTP verified via magic-link flow`,
            { userId, source: "portal_access" }
        );

        // ── Step 4: Create Clerk sign-in ticket ───────────────────────────────
        const signInToken = await client.signInTokens.createSignInToken({
            userId: user.clerk_id,
            expiresInSeconds: 300,
        });

        log(`Clerk sign-in ticket created for ${user.email}`);

        // ── Step 5: Fetch the fully-enriched profile (AFTER verification) ─────
        // getFullUserProfile joins user_communities and user_industries, so it
        // returns the Community, Sub-Community, Industry, etc. that were stored
        // by provisionUser() during the /api/zoho/provision call.
        let fullUser = await getFullUserProfile(user.clerk_id);

        if (!fullUser || normalizedEmail.endsWith("@phone.energdive.com")) {
            log(`Skipping external sync — no profile or dummy email`);
            return NextResponse.json({ success: true, ticket: signInToken.token });
        }

        // Helper: filter null/undefined/empty strings from array fields
        const toCleanArray = (arr: Array<string | null> | undefined): string[] => {
            if (!arr) return [];
            return arr.filter((v): v is string => !!v && v.trim() !== "" && v.trim() !== "undefined" && v.trim() !== "null");
        };

        let communities = toCleanArray(fullUser.communities);
        let subCommunities = toCleanArray(fullUser.sub_communities);
        let industries = toCleanArray(fullUser.industries);
        let subIndustries = toCleanArray(fullUser.sub_industries);

        // ── Step 5.5: CRM Lead Fallback ──────────────────────────────────────
        // If communities/phone are empty, the Deluge script may not have sent
        // them (timing issue: split-community-portal.dg hasn't run yet).
        // Fetch the CRM lead directly from Zoho API and recover the data.
        const needsCommunityFallback = communities.length === 0;
        const needsPhoneFallback = !fullUser.phone;

        if ((needsCommunityFallback || needsPhoneFallback) && fullUser.crm_lead_id) {
            log(`Profile missing data (communities=${communities.length}, phone=${fullUser.phone}). Fetching CRM lead ${fullUser.crm_lead_id}...`);
            try {
                const { getLeadById } = await import("@/lib/zoho");
                const { parseCommunityPortal } = await import("@/lib/zoho-leads");
                const crmLead = await getLeadById(fullUser.crm_lead_id);

                if (crmLead) {
                    log(`CRM lead fetched: Community_Portal=${JSON.stringify(crmLead.Community_Portal)}, Community=${JSON.stringify(crmLead.Community)}, Sub_Community=${JSON.stringify(crmLead.Sub_Community)}, Phone=${crmLead.Phone}, Mobile=${crmLead.Mobile}`);

                    // ── Recover phone ─────────────────────────────────────────
                    const crmPhone = crmLead.Mobile || crmLead.Phone || null;
                    if (needsPhoneFallback && crmPhone) {
                        await query(
                            `UPDATE users SET phone = $2, updated_at = NOW()
                             WHERE id = $1 AND (phone IS NULL OR phone = '')`,
                            [userId, crmPhone]
                        );
                        log(`Phone recovered from CRM lead: ${crmPhone}`);
                    }

                    // ── Recover communities ───────────────────────────────────
                    if (needsCommunityFallback) {
                        // Try Community_Portal first (combined field), then direct fields
                        let crmCommunities: string[] = [];
                        let crmSubCommunities: string[] = [];

                        const portalValues = Array.isArray(crmLead.Community_Portal)
                            ? crmLead.Community_Portal
                            : typeof crmLead.Community_Portal === "string" && crmLead.Community_Portal
                            ? crmLead.Community_Portal.split(";").map((s: string) => s.trim()).filter(Boolean)
                            : [];

                        if (portalValues.length > 0) {
                            const parsed = parseCommunityPortal(portalValues);
                            crmCommunities = parsed.communities;
                            crmSubCommunities = parsed.subCommunities;
                        }

                        // Also try direct Community / Sub_Community fields
                        if (crmCommunities.length === 0) {
                            crmCommunities = Array.isArray(crmLead.Community)
                                ? crmLead.Community.filter(Boolean)
                                : typeof crmLead.Community === "string" && crmLead.Community
                                ? crmLead.Community.split(";").map((s: string) => s.trim()).filter(Boolean)
                                : [];
                        }
                        if (crmSubCommunities.length === 0) {
                            crmSubCommunities = Array.isArray(crmLead.Sub_Community)
                                ? crmLead.Sub_Community.filter(Boolean)
                                : typeof crmLead.Sub_Community === "string" && crmLead.Sub_Community
                                ? crmLead.Sub_Community.split(";").map((s: string) => s.trim()).filter(Boolean)
                                : [];
                        }

                        if (crmCommunities.length > 0) {
                            log(`Recovered from CRM: communities=[${crmCommunities}], subs=[${crmSubCommunities}]`);
                            // Store in user_communities via provisionUser-style matching
                            const { getClient } = await import("@/lib/db");
                            const dbClient = await getClient();
                            try {
                                await dbClient.query("BEGIN");
                                const insertedPairs: string[] = [];

                                for (const commName of crmCommunities) {
                                    const commResult = await dbClient.query(
                                        `SELECT id FROM communities WHERE LOWER(name) = LOWER($1) LIMIT 1`,
                                        [commName.trim()]
                                    );
                                    if (commResult.rows.length === 0) {
                                        log(`Community not found in DB: "${commName}"`);
                                        continue;
                                    }
                                    const communityId = commResult.rows[0].id;

                                    let matchedAnySub = false;
                                    for (const subName of crmSubCommunities) {
                                        const subResult = await dbClient.query(
                                            `SELECT id FROM sub_communities
                                             WHERE community_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
                                            [communityId, subName.trim()]
                                        );
                                        if (subResult.rows.length > 0) {
                                            const subCommunityId = subResult.rows[0].id;
                                            const pairKey = `${communityId}-${subCommunityId}`;
                                            if (!insertedPairs.includes(pairKey)) {
                                                await dbClient.query(
                                                    `INSERT INTO user_communities (user_id, community_id, sub_community_id)
                                                     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                                                    [userId, communityId, subCommunityId]
                                                );
                                                insertedPairs.push(pairKey);
                                                matchedAnySub = true;
                                            }
                                        }
                                    }

                                    if (!matchedAnySub) {
                                        const fallback = await dbClient.query(
                                            `SELECT id FROM sub_communities WHERE community_id = $1 ORDER BY id LIMIT 1`,
                                            [communityId]
                                        );
                                        if (fallback.rows[0]?.id) {
                                            const pairKey = `${communityId}-${fallback.rows[0].id}`;
                                            if (!insertedPairs.includes(pairKey)) {
                                                await dbClient.query(
                                                    `INSERT INTO user_communities (user_id, community_id, sub_community_id)
                                                     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
                                                    [userId, communityId, fallback.rows[0].id]
                                                );
                                                insertedPairs.push(pairKey);
                                            }
                                        }
                                    }
                                }

                                await dbClient.query("COMMIT");
                                log(`CRM fallback stored ${insertedPairs.length} community pairs`);
                            } catch (dbErr) {
                                await dbClient.query("ROLLBACK");
                                throw dbErr;
                            } finally {
                                dbClient.release();
                            }

                            // Re-fetch profile with updated communities
                            fullUser = await getFullUserProfile(user.clerk_id);
                            communities = toCleanArray(fullUser?.communities);
                            subCommunities = toCleanArray(fullUser?.sub_communities);
                            industries = toCleanArray(fullUser?.industries);
                            subIndustries = toCleanArray(fullUser?.sub_industries);
                        }
                    }
                } else {
                    log(`CRM lead ${fullUser.crm_lead_id} not found in Zoho`);
                }
            } catch (crmFallbackErr: any) {
                log(`CRM fallback failed (non-fatal): ${crmFallbackErr.message}`);
            }
        }

        // Reload membership_id — the DB trigger may have just assigned it
        const membershipResult = await query(
            `SELECT membership_id, phone FROM users WHERE id = $1 LIMIT 1`,
            [userId]
        );
        const membershipId = membershipResult.rows[0]?.membership_id || undefined;
        // Use refreshed phone from DB (may have been updated by CRM fallback)
        const userPhone = membershipResult.rows[0]?.phone || fullUser.phone || null;

        log(`Enriched profile: communities=[${communities}], subs=[${subCommunities}], phone=${userPhone}, membership=${membershipId}`);

        // ── Step 6: Sync to Brevo with all enriched fields ────────────────────
        // Uses syncVerifiedUserToBrevo which maps all fields including
        // COMMUNITY, SUB_COMMUNITY, PHONE, JOB_TITLE, MEMBERSHIP_ID.
        try {
            const cleanString = (s: string | null | undefined) => s && s !== "undefined" && s !== "null" ? s : undefined;

            await syncVerifiedUserToBrevo({
                email: normalizedEmail,
                name: cleanString([fullUser.first_name, fullUser.last_name].filter(Boolean).join(" ")),
                phone: cleanString(userPhone),
                company: cleanString(fullUser.organization),
                jobTitle: cleanString(fullUser.job_title),
                membershipId,
                source: "Portal",
                communities,
                subCommunities,
                industries,
                subIndustries,
                utm_source: finalUtmSource,
                utm_medium: finalUtmMedium,
                utm_campaign: finalUtmCampaign,
                utm_term: finalUtmTerm,
                utm_content: finalUtmContent,
            });

            log(`✅ Synced to Brevo: ${normalizedEmail}`);
            await logEvent("BREVO_SYNC_SUCCESS", normalizedEmail, "Synced after email OTP verification");
        } catch (brevoErr: any) {
            // Non-fatal — user can still sign in
            console.error(`[MAGIC-OTP-VERIFY:${requestId}] Brevo sync failed:`, brevoErr.message);
            await logEvent("BREVO_SYNC_FAILED", normalizedEmail, `Brevo sync failed: ${brevoErr.message}`);
        }

        // ── Step 7: Update Zoho CRM lead with enriched data ───────────────────
        // The CRM lead was already created by the Zoho Form → default integration.
        // We UPDATE (upsert) it here with community, sub-community, phone, and
        // industry data that is now available post-verification.
        // This replaces the previous approach of creating a duplicate blank lead.
        // Fetch from Brevo to ensure we have the latest enriched data
        let brevoData: Record<string, any> | null = null;
        try {
            const { getBrevoContact } = await import("@/lib/brevoSync");
            brevoData = await getBrevoContact(normalizedEmail);
        } catch (e) {
            console.warn(`[MAGIC-OTP-VERIFY:${requestId}] Could not fetch Brevo contact`, e);
        }

        try {
            const nameParts = [fullUser.first_name, fullUser.last_name].filter(Boolean);

            const bCommunities = brevoData?.COMMUNITY ? brevoData.COMMUNITY.split(",").map((s: string) => s.trim()).filter(Boolean) : communities;
            const bSubCommunities = brevoData?.SUB_COMMUNITY ? brevoData.SUB_COMMUNITY.split(",").map((s: string) => s.trim()).filter(Boolean) : subCommunities;
            const bFirstName = brevoData?.FIRSTNAME || nameParts[0] || "";
            const bLastName = brevoData?.LASTNAME || nameParts[1] || nameParts[0] || "";

            const zohoLeadData: any = {
                First_Name: bFirstName,
                Last_Name: bLastName,
                Email: normalizedEmail,
                Phone: brevoData?.PHONE || userPhone || undefined,
                Mobile: brevoData?.PHONE || userPhone || undefined,
                Company: brevoData?.ORGANISATION || fullUser.organization || undefined,
                Designation: brevoData?.JOB_TITLE || fullUser.job_title || undefined,
                Lead_Source: "ENDV Portal CRM Lead",
                Industry: brevoData?.INDUSTRY || industries[0] || undefined,
                Industry_Sub_Category: brevoData?.SUB_INDUSTRY || subIndustries[0] || undefined,
                Community: bCommunities.length > 0 ? bCommunities : undefined,
                Sub_Community: bSubCommunities.length > 0 ? bSubCommunities : undefined,
                Invite_Source: "EnergClub",
                City: fullUser.state || undefined,
                Country: fullUser.country || undefined,
                Source: finalUtmSource || undefined,
                Medium: finalUtmMedium || undefined,
                Campaign: finalUtmCampaign || undefined,
                Term: finalUtmTerm || undefined,
                Content: finalUtmContent || undefined,
            };

            // Use original community_portal paired values from pending_verifications
            // instead of generateCommunityPortal() which creates wrong cartesian products.
            // e.g. if user selected "Power Generation-Solar" and "Oil & Gas-Upstream",
            // we send exactly those two — NOT all 4 combinations.
            if (pvCommunityPortal) {
                const portalPairs = pvCommunityPortal.split(";").map((s: string) => s.trim()).filter(Boolean);
                if (portalPairs.length > 0) {
                    zohoLeadData.Community_Portal = portalPairs;
                    log(`Using original community_portal pairs: [${portalPairs}]`);
                }
            } else if (bCommunities.length > 0 && bSubCommunities.length > 0) {
                // Fallback: only for non-Zoho-Form leads (portal onboarding)
                // where we don't have the original portal values.
                zohoLeadData.Community_Portal = generateCommunityPortal(
                    bCommunities,
                    bSubCommunities
                );
                log(`Generated community_portal (fallback): [${zohoLeadData.Community_Portal}]`);
            }

            zohoLeadData.Owner = process.env.ZOHO_ITEN_MEDIA_OWNER_ID || "651593000000305001";
            const zohoResult = await createZohoLead(zohoLeadData);

            // Store the NEW CRM lead ID back on the user row
            await query(
                `UPDATE users
                 SET crm_lead_id = COALESCE(crm_lead_id, $2),
                     updated_at  = NOW()
                 WHERE id = $1`,
                [userId, zohoResult.id]
            );

            log(`✅ CRM lead ${zohoResult.action}: ${zohoResult.id}`);
            await logEvent("CRM_SYNC_SUCCESS", normalizedEmail, `CRM lead ${zohoResult.action}: ${zohoResult.id}`);
        } catch (crmErr: any) {
            // Non-fatal — Brevo sync succeeded, user can still sign in
            console.error(`[MAGIC-OTP-VERIFY:${requestId}] CRM sync failed:`, crmErr.message);
            await logEvent("CRM_SYNC_FAILED", normalizedEmail, `CRM sync failed: ${crmErr.message}`);
        }

        return NextResponse.json({
            success: true,
            ticket: signInToken.token,
        });
    } catch (error: any) {
        console.error(`[MAGIC-OTP-VERIFY:${requestId}] Unhandled error:`, error);
        return NextResponse.json(
            { error: error?.message || "Internal server error" },
            { status: 500 }
        );
    }
}