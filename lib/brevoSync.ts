/**
 * Compatibility names for existing Zoho webhooks and older application callers.
 * All contact creation/synchronization now routes to Listmonk; no Brevo API calls.
 * The database, not webhook payloads, determines registered marketing eligibility.
 */
import { query } from "@/lib/db";
import { getFullUserProfile } from "@/lib/getFullUserProfile";
import {
    isRegisteredListmonkEligible, syncRegisteredUserToListmonk,
    trackRegistrationContactInListmonk, type RegisteredListmonkProfile,
} from "@/lib/listmonk";

export interface VerifiedUserBrevoPayload {
    email: string;
    name?: string;
    salutation?: string;
    phone?: string;
    company?: string;
    jobTitle?: string;
    membershipId?: string;
    source?: string;
    communities?: string[];
    subCommunities?: string[];
    industries?: string[];
    subIndustries?: string[];
    utm_source?: string | null;
    utm_medium?: string | null;
    utm_campaign?: string | null;
    utm_term?: string | null;
    utm_content?: string | null;
    preferredFrequency?: string | null;
}

export interface PartialBrevoPayload {
    email: string;
    name?: string;
    phone?: string;
    company?: string;
    jobTitle?: string;
    communities?: string[];
    subCommunities?: string[];
    industry?: string;
    source?: string;
}


type LocalProfile = RegisteredListmonkProfile & {
    clerk_id?: string | null; phone?: string | null; organization?: string | null; job_title?: string | null;
    salutation?: string | null;
};
function normalize(email: string): string {
    return typeof email === "string" ? email.trim().toLowerCase() : "";
}

async function localProfile(email: string): Promise<LocalProfile | null> {
    const result = await query<LocalProfile>(
        "SELECT clerk_id, email, first_name, last_name, phone, organization, job_title, salutation, onboarding_completed, verification_status, content_digest_opted_out, preferred_frequency, preferred_formats, membership_id, source FROM users WHERE LOWER(email) = $1 LIMIT 2",
        [email]
    );
    if (result.rows.length > 1) throw new Error("Contact identity requires reconciliation");
    const row = result.rows[0];
    if (!row) return null;
    if (!row.clerk_id) return row;
    const profile = await getFullUserProfile(row.clerk_id);
    // Do not sync a different address if a profile changes between these queries.
    if (!profile || normalize(profile.email) !== email) throw new Error("Contact identity changed during reconciliation");
    return profile;
}

async function suppressed(email: string): Promise<boolean> {
    const result = await query<{ suppressed: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM users WHERE LOWER(email) = $1 AND content_digest_opted_out = true UNION ALL SELECT 1 FROM subscribe_letterbox WHERE LOWER(email) = $1 AND content_digest_opted_out = true) AS suppressed",
        [email]
    );
    return result.rows[0]?.suppressed === true;
}

export async function syncPartialContactToBrevo(user: PartialBrevoPayload) {
    const email = normalize(user.email);
    if (!email || email.endsWith("@phone.energdive.com")) return "skipped_invalid_email";
    if (await suppressed(email)) return "skipped_blocklisted";
    // Unauthenticated partial submissions must never modify an existing
    // account or promote an address into a marketing audience.
    return trackRegistrationContactInListmonk({ email, name: user.name, source: user.source }, "partial");
}

export async function syncPartialZohoLeadToBrevo(user: PartialBrevoPayload) {
    return syncPartialContactToBrevo({ ...user, source: "Zoho Form" });
}

export async function syncVerifiedUserToBrevo(user: VerifiedUserBrevoPayload) {
    const email = normalize(user.email);
    if (!email || email.endsWith("@phone.energdive.com")) return "skipped_invalid_email";
    if (await suppressed(email)) return "skipped_blocklisted";
    const profile = await localProfile(email);
    if (profile && isRegisteredListmonkEligible(profile)) {
        return syncRegisteredUserToListmonk(profile);
    }
    // Verified does not mean marketing consent. Incomplete registrations go
    // to tracking; completed users without preferences are held privately.
    return trackRegistrationContactInListmonk({
        email, name: profile ? [profile.first_name, profile.last_name].filter(Boolean).join(" ") || undefined : user.name,
        source: profile?.source || user.source || "website",
        verificationStatus: profile?.verification_status || "pending",
    }, profile?.onboarding_completed === true ? "holding" : "partial");
}

export default async function syncUserToBrevo(user: {email?: string | null; first_name?: string | null; last_name?: string | null; source?: string | null; [key: string]: unknown}) {
    return syncVerifiedUserToBrevo({ email: user.email || "", name: [user.first_name, user.last_name].filter(Boolean).join(" "), source: user.source || undefined });
}

/** Legacy CRM enrichment shape, sourced from the authoritative local profile. */
export async function getBrevoContact(email: string): Promise<Record<string, string | undefined> | null> {
    const normalized = normalize(email);
    if (!normalized || normalized.endsWith("@phone.energdive.com")) return null;
    const profile = await localProfile(normalized);
    if (!profile) return null;
    const join = (values?: string[] | null) => values?.filter(Boolean).join(",");
    return {
        FIRSTNAME: profile.first_name || undefined, LASTNAME: profile.last_name || undefined,
        PHONE: profile.phone || undefined, ORGANISATION: profile.organization || undefined,
        JOB_TITLE: profile.job_title || undefined, SALUTATION: profile.salutation || undefined,
        COMMUNITY: join(profile.communities), SUB_COMMUNITY: join(profile.sub_communities),
        INDUSTRY: join(profile.industries), SUB_INDUSTRY: join(profile.sub_industries),
        FREQUENCY: profile.preferred_frequency || undefined, MEMBERSHIP_ID: profile.membership_id || undefined,
    };
}

/** Marketplace enquiries are not marketing signups. Keep them in holding
 * without changing a pre-existing subscriber. */
export async function trackMarketplaceContact(email: string, name: string) {
    email = normalize(email);
    if (!email || await suppressed(email)) return "skipped_blocklisted";
    return trackRegistrationContactInListmonk({ email, name, source: "Marketplace enquiry" }, "holding");
}
