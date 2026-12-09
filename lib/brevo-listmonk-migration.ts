import { createHash } from "node:crypto";
import {
    ListmonkClient,
    type ListmonkSubscriber,
    type ListmonkSubscriberAttributes,
    normalizeListmonkEmail,
    normalizeListmonkFrequency,
    type RegisteredListmonkProfile,
} from "./listmonk";
import { listmonkEmailFingerprint, reportListmonkReconciliationIssue } from "./listmonk-reconciliation";

/**
 * Offline planning and explicitly-confirmed migration support. This module
 * accepts a pre-exported Brevo snapshot and an approved canonical profile
 * snapshot; it never reads Energdive's database or Brevo itself.
 */
export const LISTMONK_MIGRATION_DESTINATIONS = {
    newsletter: { id: 3, name: "ENERGDIVE Newsletter Subscriber" },
    registered: { id: 4, name: "ENERGDIVE SUBSCRIBER" },
    suppressed: { id: 5, name: "ENERGDIVE Unsubscribers" },
    partial: { id: 6, name: "ENERGDIVE Partial Subscriber" },
    holding: { id: 7, name: "ENERGDIVE Legacy / Unclassified" },
} as const;

const BREVO_REGISTERED_LIST_ID = 7;
const BREVO_SUPPRESSED_LIST_ID = 8;
const BREVO_PARTIAL_LIST_ID = 21;
const BREVO_NEWSLETTER_LIST_ID = 24;
const BREVO_SPECIAL_MAPPING_LIST_ID = 29;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type HistoricalBrevoContact = {
    email: string;
    listIds?: number[];
    attributes?: Record<string, unknown>;
    emailBlacklisted?: boolean;
    bounced?: boolean;
    complained?: boolean;
    name?: string;
    marketingConsent?: boolean;
    source?: string;
};

export type CanonicalMigrationProfile = RegisteredListmonkProfile & {
    marketingConsent?: boolean;
};

export type MigrationListFixture = { id: number; name: string };

export type BrevoListmonkMigrationSnapshot = {
    version: 1;
    /** Local fixture/export metadata only; no Listmonk API verification occurs. */
    listFixtures: MigrationListFixture[];
    brevoContacts: HistoricalBrevoContact[];
    canonicalProfiles?: CanonicalMigrationProfile[];
    /** Normalized emails suppressed by the canonical local source of truth. */
    locallySuppressedEmails?: string[];
};

export type MigrationClassification = "registered" | "newsletter_only" | "partial" | "suppressed" | "unclassified";
export type MigrationOperation =
    | "create_or_update_registered"
    | "create_or_update_newsletter"
    | "create_or_update_partial"
    | "create_or_update_unclassified"
    | "blocklist";

export type MigrationCandidate = {
    email: string;
    fingerprint: string;
    classification: MigrationClassification;
    operation: MigrationOperation;
    targetLists: number[];
    reasons: string[];
    contact: HistoricalBrevoContact;
    canonical?: CanonicalMigrationProfile;
};

export type BrevoSourceListReconciliation = {
    brevoListId: number;
    validContacts: number;
    plannedList3: number;
    plannedList4: number;
    plannedList5: number;
    plannedList6: number;
    plannedList7: number;
};

export type BrevoSourceCombinationReconciliation = {
    brevoLists: number[];
    validContacts: number;
    verifiedConsentContacts: number;
    suppressedContacts: number;
    plannedList3: number;
    plannedList4: number;
    plannedList5: number;
    plannedList6: number;
    plannedList7: number;
    targetListCombinations: Record<string, number>;
};

export type List3AndList6OverlapReconciliation = {
    totalContacts: number;
    targetListCombinations: Record<string, number>;
    allInBrevoLists21And24: boolean;
    allVerifiedMarketingConsent: boolean;
    brevoList21And24OverlapTotal: number;
    brevoList21And24SuppressedToList5: number;
};

export type RedactedMigrationReport = {
    manifestSha256: string;
    generatedAt: string;
    totalSourceRows: number;
    uniqueCandidates: number;
    duplicateRowsCollapsed: number;
    counts: Record<MigrationClassification, number>;
    listReconciliation: {
        destinationLists: {
            list3Newsletter: number;
            list4Registered: number;
            list5Suppressed: number;
            list6Partial: number;
            list7Holding: number;
            campaignEligibleContacts: number;
            multiListContacts: number;
            totalUniqueRepresented: number;
        };
        overlapCounts: Record<string, number>;
        brevoSourceMemberships: BrevoSourceListReconciliation[];
        brevoSourceCombinationMemberships: BrevoSourceCombinationReconciliation[];
        list21RemovedForList7OverlapCount: number;
        list3AndList6Overlap: List3AndList6OverlapReconciliation;
        explanatoryNotes: string[];
    };
    operations: Array<{
        fingerprint: string;
        classification: MigrationClassification;
        operation: MigrationOperation;
        targetLists: number[];
        reasons: string[];
    }>;
};

export type AppliedMigrationResult = {
    fingerprint: string;
    classification: MigrationClassification;
    result: "created" | "updated" | "blocklisted" | "skipped_unowned" | "skipped_blocklisted" | "failed";
    detail?: string;
};

function attributesRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function hasSuppressionAttribute(contact: HistoricalBrevoContact): boolean {
    const attributes = attributesRecord(contact.attributes);
    return Boolean(attributes.UNSUB_DATE || attributes.BLOCKLISTED || attributes.EMAIL_BLACKLISTED);
}

function isSuppressed(contact: HistoricalBrevoContact, localSuppressed: Set<string>): boolean {
    const lists = new Set(contact.listIds || []);
    return localSuppressed.has(normalizeListmonkEmail(contact.email))
        || contact.emailBlacklisted === true
        || contact.bounced === true
        || contact.complained === true
        || lists.has(BREVO_SUPPRESSED_LIST_ID)
        || hasSuppressionAttribute(contact);
}

function hasList(contact: HistoricalBrevoContact, listId: number): boolean {
    return Boolean(contact.listIds?.includes(listId));
}

function canonicalRegisteredEligible(profile: CanonicalMigrationProfile | undefined): boolean {
    return Boolean(profile
        && profile.marketingConsent === true
        && profile.onboarding_completed === true
        && profile.verification_status === "verified"
        && profile.content_digest_opted_out !== true
        && normalizeListmonkFrequency(profile.preferred_frequency) !== undefined
        && Boolean(profile.preferred_formats?.length));
}

function deduplicateBrevoSourceListIds(rawListIds: number[]): { listIds: number[]; removedList21ForList7Overlap: boolean } {
    const uniqueListIds = [...new Set(rawListIds)];
    const hasList7 = uniqueListIds.includes(BREVO_REGISTERED_LIST_ID);
    const hasList21 = uniqueListIds.includes(BREVO_PARTIAL_LIST_ID);
    if (hasList7 && hasList21) {
        return {
            listIds: uniqueListIds.filter(id => id !== BREVO_PARTIAL_LIST_ID),
            removedList21ForList7Overlap: true,
        };
    }
    return { listIds: uniqueListIds, removedList21ForList7Overlap: false };
}

function mergeContacts(contacts: HistoricalBrevoContact[]): HistoricalBrevoContact {
    const first = contacts[0];
    const listIds = [...new Set(contacts.flatMap(contact => contact.listIds || []))];
    const attributes = Object.assign({}, ...contacts.map(contact => attributesRecord(contact.attributes)));
    return {
        ...first,
        email: normalizeListmonkEmail(first.email),
        listIds,
        attributes,
        emailBlacklisted: contacts.some(contact => contact.emailBlacklisted === true),
        bounced: contacts.some(contact => contact.bounced === true),
        complained: contacts.some(contact => contact.complained === true),
        marketingConsent: contacts.some(contact => contact.marketingConsent === true),
        name: contacts.find(contact => contact.name?.trim())?.name,
        source: contacts.find(contact => contact.source?.trim())?.source,
    };
}

function asStringArray(value: unknown): string[] {
    if (Array.isArray(value)) return value.map(item => String(item).trim()).filter(Boolean);
    if (typeof value !== "string") return [];
    return value.split(",").map(item => item.trim()).filter(Boolean);
}

function mappedAttributes(candidate: MigrationCandidate): ListmonkSubscriberAttributes {
    const source = attributesRecord(candidate.contact.attributes);
    const profile = candidate.canonical;
    const preferenceSource = profile?.preferred_formats?.length ? profile.preferred_formats : asStringArray(source.PREFERENCE);
    const frequency = normalizeListmonkFrequency(profile?.preferred_frequency || source.FREQUENCY);
    const nameSource = profile?.source || candidate.contact.source || String(source.SOURCE || "brevo_migration");
    const brevoSourceLists = [...new Set((candidate.contact.listIds || []).filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b);

    const marketingEligible = candidate.targetLists.includes(3) || candidate.targetLists.includes(4);

    if (candidate.classification === "registered") {
        return {
            sync_owner: "energdive", subscriber_kind: "registered", registration_completed: true, verification_status: "verified",
            preferred_frequency: frequency, preferred_formats: preferenceSource,
            industries: profile?.industries || asStringArray(source.INDUSTRY),
            sub_industries: profile?.sub_industries || asStringArray(source.SUB_INDUSTRY),
            communities: profile?.communities || asStringArray(source.COMMUNITY),
            sub_communities: profile?.sub_communities || asStringArray(source.SUB_COMMUNITY),
            membership_id: profile?.membership_id || String(source.MEMBERSHIP_ID || ""),
            marketing_eligible: marketingEligible,
            listmonk_target_lists: candidate.targetLists,
            brevo_source_lists: brevoSourceLists,
            source: nameSource,
        };
    }
    if (candidate.classification === "newsletter_only") {
        return {
            sync_owner: "energdive", subscriber_kind: "newsletter_only", registration_completed: false,
            verification_status: "not_applicable", preferred_frequency: frequency, preferred_formats: preferenceSource,
            communities: profile?.communities || asStringArray(source.COMMUNITY),
            sub_communities: profile?.sub_communities || asStringArray(source.SUB_COMMUNITY),
            marketing_eligible: marketingEligible,
            listmonk_target_lists: candidate.targetLists,
            brevo_source_lists: brevoSourceLists,
            source: nameSource,
        };
    }
    if (candidate.classification === "partial") {
        return {
            sync_owner: "energdive", subscriber_kind: "partial", registration_completed: false,
            verification_status: profile?.verification_status || String(source.VERIFICATION_STATUS || "unknown"),
            marketing_eligible: false,
            listmonk_target_lists: candidate.targetLists,
            brevo_source_lists: brevoSourceLists,
            source: nameSource,
        };
    }
    if (candidate.classification === "unclassified") {
        return {
            sync_owner: "energdive", subscriber_kind: "unclassified", registration_completed: false,
            verification_status: profile?.verification_status || String(source.VERIFICATION_STATUS || "unknown"),
            marketing_eligible: false,
            listmonk_target_lists: candidate.targetLists,
            brevo_source_lists: brevoSourceLists,
            source: nameSource || "brevo_unclassified_migration",
        };
    }
    return {
        sync_owner: "energdive", subscriber_kind: "partial", registration_completed: false,
        verification_status: "suppressed", marketing_eligible: false,
        listmonk_target_lists: candidate.targetLists, brevo_source_lists: brevoSourceLists, source: "brevo_suppression_migration",
    };
}

function candidateName(candidate: MigrationCandidate): string | undefined {
    if (candidate.contact.name?.trim()) return candidate.contact.name.trim();
    const profile = candidate.canonical;
    const name = [profile?.first_name, profile?.last_name].filter((value): value is string => Boolean(value?.trim())).join(" ").trim();
    if (name) return name;
    const attributes = attributesRecord(candidate.contact.attributes);
    return [attributes.FIRSTNAME, attributes.LASTNAME].map(value => typeof value === "string" ? value.trim() : "").filter(Boolean).join(" ") || undefined;
}

export function validateMigrationListFixtures(fixtures: MigrationListFixture[]): void {
    for (const destination of Object.values(LISTMONK_MIGRATION_DESTINATIONS)) {
        const fixture = fixtures.find(entry => entry.id === destination.id);
        if (!fixture || fixture.name !== destination.name) {
            throw new Error(`Migration snapshot does not verify Listmonk List ${destination.id} as "${destination.name}"`);
        }
    }
}

export function buildBrevoListmonkMigrationPlan(snapshot: BrevoListmonkMigrationSnapshot, manifestSha256: string): { candidates: MigrationCandidate[]; report: RedactedMigrationReport } {
    validateMigrationListFixtures(snapshot.listFixtures);
    const contactsByEmail = new Map<string, HistoricalBrevoContact[]>();
    for (const contact of snapshot.brevoContacts) {
        const email = normalizeListmonkEmail(contact.email || "");
        if (!EMAIL_RE.test(email)) continue;
        contactsByEmail.set(email, [...(contactsByEmail.get(email) || []), { ...contact, email }]);
    }
    const canonicalByEmail = new Map<string, CanonicalMigrationProfile>();
    for (const profile of snapshot.canonicalProfiles || []) {
        if (!profile.email) continue;
        const email = normalizeListmonkEmail(profile.email);
        if (EMAIL_RE.test(email)) canonicalByEmail.set(email, { ...profile, email });
    }
    const localSuppressed = new Set((snapshot.locallySuppressedEmails || []).map(normalizeListmonkEmail));
    const candidates: MigrationCandidate[] = [];
    let list21RemovedForList7OverlapCount = 0;

    for (const [email, contacts] of contactsByEmail) {
        const merged = mergeContacts(contacts);
        const deduplicated = deduplicateBrevoSourceListIds(merged.listIds || []);
        if (deduplicated.removedList21ForList7Overlap) {
            list21RemovedForList7OverlapCount += 1;
        }
        const contact: HistoricalBrevoContact = {
            ...merged,
            listIds: deduplicated.listIds,
        };
        const canonical = canonicalByEmail.get(email);
        const reasons: string[] = [];
        let classification: MigrationClassification;
        let operation: MigrationOperation;
        let targetLists: number[];

        if (isSuppressed(contact, localSuppressed) || canonical?.content_digest_opted_out === true) {
            classification = "suppressed";
            operation = "blocklist";
            targetLists = [LISTMONK_MIGRATION_DESTINATIONS.suppressed.id];
            reasons.push("suppression_precedence");
        } else {
            const listSet = new Set<number>();
            const isRegistered = hasList(contact, BREVO_REGISTERED_LIST_ID) && canonicalRegisteredEligible(canonical);
            const isConsentedNewsletter = hasList(contact, BREVO_NEWSLETTER_LIST_ID) && contact.marketingConsent === true;

            if (isRegistered) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.registered.id);
                reasons.push("brevo_list_7_and_canonical_verified_onboarded_consent");
            }
            if (isConsentedNewsletter) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.newsletter.id);
                reasons.push("brevo_list_24_with_explicit_marketing_consent");
            }
            if (hasList(contact, BREVO_PARTIAL_LIST_ID)) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.partial.id);
                reasons.push("brevo_list_21_partial_tracking_only");
            }
            if (hasList(contact, BREVO_REGISTERED_LIST_ID) && !isRegistered) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.holding.id);
                reasons.push("brevo_list_7_without_registered_eligibility");
            }
            if (hasList(contact, BREVO_NEWSLETTER_LIST_ID) && !isConsentedNewsletter) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.holding.id);
                reasons.push("newsletter_consent_not_verified");
            }
            if (listSet.size === 0) {
                listSet.add(LISTMONK_MIGRATION_DESTINATIONS.holding.id);
                reasons.push("no_supported_source_list");
            }

            targetLists = [...listSet].sort((a, b) => a - b);
            if (targetLists.includes(LISTMONK_MIGRATION_DESTINATIONS.registered.id)) {
                classification = "registered";
                operation = "create_or_update_registered";
            } else if (targetLists.includes(LISTMONK_MIGRATION_DESTINATIONS.newsletter.id)) {
                classification = "newsletter_only";
                operation = "create_or_update_newsletter";
            } else if (targetLists.includes(LISTMONK_MIGRATION_DESTINATIONS.partial.id)) {
                classification = "partial";
                operation = "create_or_update_partial";
            } else {
                classification = "unclassified";
                operation = "create_or_update_unclassified";
            }

            // Explicit, approved mappings for Brevo List 29 combinations.
            // True suppression (Brevo List 8, blacklist/bounce/complaint, local suppression,
            // or canonical opt-out) is handled above and always retains precedence.
            const sourceCombinationKey = [...new Set(contact.listIds || [])]
                .sort((a, b) => a - b)
                .join(',');
            const explicitList29Mappings: Record<string, number[]> = {
                [String(BREVO_SPECIAL_MAPPING_LIST_ID)]: [LISTMONK_MIGRATION_DESTINATIONS.registered.id],
                [`${BREVO_PARTIAL_LIST_ID},${BREVO_SPECIAL_MAPPING_LIST_ID}`]: [LISTMONK_MIGRATION_DESTINATIONS.partial.id],
                [`${BREVO_REGISTERED_LIST_ID},${BREVO_SPECIAL_MAPPING_LIST_ID}`]: [LISTMONK_MIGRATION_DESTINATIONS.registered.id],
                [`${BREVO_NEWSLETTER_LIST_ID},${BREVO_SPECIAL_MAPPING_LIST_ID}`]: [LISTMONK_MIGRATION_DESTINATIONS.newsletter.id],
                [`${BREVO_PARTIAL_LIST_ID},${BREVO_NEWSLETTER_LIST_ID},${BREVO_SPECIAL_MAPPING_LIST_ID}`]: [
                    LISTMONK_MIGRATION_DESTINATIONS.newsletter.id,
                    LISTMONK_MIGRATION_DESTINATIONS.partial.id,
                ],
            };
            const explicitTargets = explicitList29Mappings[sourceCombinationKey];
            if (explicitTargets) {
                targetLists = [...explicitTargets].sort((a, b) => a - b);
                reasons.push(`explicit_brevo_source_combination_${sourceCombinationKey.replaceAll(',', '_')}`);
            }
        }
        candidates.push({ email, fingerprint: listmonkEmailFingerprint(email), classification, operation, targetLists, reasons, contact, canonical });
    }

    const counts: Record<MigrationClassification, number> = { registered: 0, newsletter_only: 0, partial: 0, suppressed: 0, unclassified: 0 };
    const overlapCounts: Record<string, number> = {};
    for (const candidate of candidates) {
        counts[candidate.classification]++;
        const key = `[${candidate.targetLists.join(",")}]`;
        overlapCounts[key] = (overlapCounts[key] || 0) + 1;
    }

    const supportedBrevoLists = [
        BREVO_REGISTERED_LIST_ID,
        BREVO_SUPPRESSED_LIST_ID,
        BREVO_PARTIAL_LIST_ID,
        BREVO_NEWSLETTER_LIST_ID,
        BREVO_SPECIAL_MAPPING_LIST_ID,
    ];

    function summarizePlannedLists(members: MigrationCandidate[]) {
        return {
            validContacts: members.length,
            plannedList3: members.filter(c => c.targetLists.includes(3)).length,
            plannedList4: members.filter(c => c.targetLists.includes(4)).length,
            plannedList5: members.filter(c => c.targetLists.includes(5)).length,
            plannedList6: members.filter(c => c.targetLists.includes(6)).length,
            plannedList7: members.filter(c => c.targetLists.includes(7)).length,
        };
    }

    const brevoSourceMemberships: BrevoSourceListReconciliation[] = supportedBrevoLists.map(brevoListId => ({
        brevoListId,
        ...summarizePlannedLists(candidates.filter(candidate => hasList(candidate.contact, brevoListId))),
    }));

    const membersByCombination = new Map<string, { brevoLists: number[]; members: MigrationCandidate[] }>();
    for (const candidate of candidates) {
        const brevoLists = supportedBrevoLists.filter(id => hasList(candidate.contact, id));
        const key = `[${brevoLists.join(",")}]`;
        const entry = membersByCombination.get(key) || { brevoLists, members: [] };
        entry.members.push(candidate);
        membersByCombination.set(key, entry);
    }

    const brevoSourceCombinationMemberships: BrevoSourceCombinationReconciliation[] = [...membersByCombination.values()]
        .sort((a, b) => b.members.length - a.members.length || a.brevoLists.join(",").localeCompare(b.brevoLists.join(",")))
        .map(({ brevoLists, members }) => {
            const targetListCombinations: Record<string, number> = {};
            for (const member of members) {
                const targetKey = `[${member.targetLists.join(",")}]`;
                targetListCombinations[targetKey] = (targetListCombinations[targetKey] || 0) + 1;
            }
            return {
                brevoLists,
                ...summarizePlannedLists(members),
                verifiedConsentContacts: members.filter(c => c.contact.marketingConsent === true).length,
                suppressedContacts: members.filter(c => c.classification === "suppressed").length,
                targetListCombinations,
            };
        });

    const list3And6Candidates = candidates.filter(c => c.targetLists.includes(3) && c.targetLists.includes(6));
    const list3And6TargetCombinations: Record<string, number> = {};
    for (const candidate of list3And6Candidates) {
        const key = `[${candidate.targetLists.join(",")}]`;
        list3And6TargetCombinations[key] = (list3And6TargetCombinations[key] || 0) + 1;
    }
    const brevo21And24Members = candidates.filter(
        c => hasList(c.contact, BREVO_PARTIAL_LIST_ID) && hasList(c.contact, BREVO_NEWSLETTER_LIST_ID)
    );
    const brevo21And24SuppressedToList5 = brevo21And24Members.filter(c => c.classification === "suppressed").length;
    const list3AndList6Overlap: List3AndList6OverlapReconciliation = {
        totalContacts: list3And6Candidates.length,
        targetListCombinations: list3And6TargetCombinations,
        allInBrevoLists21And24: list3And6Candidates.every(
            c => hasList(c.contact, BREVO_PARTIAL_LIST_ID) && hasList(c.contact, BREVO_NEWSLETTER_LIST_ID)
        ),
        allVerifiedMarketingConsent: list3And6Candidates.every(c => c.contact.marketingConsent === true),
        brevoList21And24OverlapTotal: brevo21And24Members.length,
        brevoList21And24SuppressedToList5: brevo21And24SuppressedToList5,
    };

    const list3And6BreakdownText = Object.entries(list3And6TargetCombinations)
        .map(([combo, count]) => `${combo}=${count}`)
        .join(" + ");
    const brevo21Membership = brevoSourceMemberships.find(entry => entry.brevoListId === BREVO_PARTIAL_LIST_ID);
    const brevo24Membership = brevoSourceMemberships.find(entry => entry.brevoListId === BREVO_NEWSLETTER_LIST_ID);
    const explanatoryNotes: string[] = [
        `Brevo source-list deduplication removed List 21 for ${list21RemovedForList7OverlapCount} normalized-email contacts also present in Brevo List 7 (retaining List 7, List 24, and all other memberships).`,
        list3And6Candidates.length > 0
            ? `Listmonk List 3 + List 6 overlap totals ${list3And6Candidates.length} contacts (${list3And6BreakdownText}); include multi-list combinations such as [3,4,6] alongside [3,6] and [3,6,7].`
            : "No contacts are planned for both Listmonk List 3 and List 6.",
        list3And6Candidates.length > 0
            ? `Source verification for List 3 + List 6 overlap: all ${list3And6Candidates.length} originate from Brevo Lists 21 + 24 (${list3AndList6Overlap.allInBrevoLists21And24}) and carry verified marketingConsent=true (${list3AndList6Overlap.allVerifiedMarketingConsent}).`
            : "Source verification for List 3 + List 6 overlap: 0 contacts.",
        `Brevo Lists 21 + 24 source overlap totals ${brevo21And24Members.length} contacts: ${list3And6Candidates.length} non-suppressed contacts map to both Listmonk Lists 3 and 6, and ${brevo21And24SuppressedToList5} suppressed contacts route exclusively to List 5.`,
        `Single-list brevoSourceMemberships counts (List 21 plannedList3=${brevo21Membership?.plannedList3 ?? 0}, List 24 plannedList6=${brevo24Membership?.plannedList6 ?? 0}) project per source list and overlap across multi-list Brevo contacts; brevoSourceCombinationMemberships partitions each unique candidate by exact supported Brevo list combination.`,
    ];

    const list3Newsletter = candidates.filter(c => c.targetLists.includes(3)).length;
    const list4Registered = candidates.filter(c => c.targetLists.includes(4)).length;
    const list5Suppressed = candidates.filter(c => c.targetLists.includes(5)).length;
    const list6Partial = candidates.filter(c => c.targetLists.includes(6)).length;
    const list7Holding = candidates.filter(c => c.targetLists.includes(7)).length;
    const campaignEligibleContacts = candidates.filter(c => c.targetLists.includes(3) || c.targetLists.includes(4)).length;
    const multiListContacts = candidates.filter(c => c.targetLists.length > 1).length;

    return {
        candidates,
        report: {
            manifestSha256,
            generatedAt: new Date().toISOString(),
            totalSourceRows: snapshot.brevoContacts.length,
            uniqueCandidates: candidates.length,
            duplicateRowsCollapsed: snapshot.brevoContacts.length - candidates.length,
            counts,
            listReconciliation: {
                destinationLists: {
                    list3Newsletter,
                    list4Registered,
                    list5Suppressed,
                    list6Partial,
                    list7Holding,
                    campaignEligibleContacts,
                    multiListContacts,
                    totalUniqueRepresented: candidates.length,
                },
                overlapCounts,
                brevoSourceMemberships,
                brevoSourceCombinationMemberships,
                list21RemovedForList7OverlapCount,
                list3AndList6Overlap,
                explanatoryNotes,
            },
            operations: candidates.map(candidate => ({
                fingerprint: candidate.fingerprint,
                classification: candidate.classification,
                operation: candidate.operation,
                targetLists: candidate.targetLists,
                reasons: candidate.reasons,
            })),
        },
    };
}

function owned(subscriber: ListmonkSubscriber): boolean {
    return subscriber.attribs?.sync_owner === "energdive";
}

function removeListsFor(targetLists: number[]): number[] {
    return [
        LISTMONK_MIGRATION_DESTINATIONS.newsletter.id,
        LISTMONK_MIGRATION_DESTINATIONS.registered.id,
        LISTMONK_MIGRATION_DESTINATIONS.partial.id,
        LISTMONK_MIGRATION_DESTINATIONS.holding.id,
    ].filter(id => !targetLists.includes(id));
}

export type ZeroEmailSafetyAudit = {
    verifiedLists: number[];
    smtpEnabledCount: number;
    sendOptinConfirmation: boolean;
    enabledMessengersCount: number;
    blockingCampaignCount: number;
};

/**
 * Verifies Listmonk destination lists, privacy, campaign state, and
 * infrastructure-level outbound email blocks before any --apply mutation.
 */
export async function assertZeroEmailMigrationSafety(client: ListmonkClient): Promise<ZeroEmailSafetyAudit> {
    const [lists, campaigns, settings] = await Promise.all([
        client.getLists(),
        client.getCampaigns(),
        client.getSettings(),
    ]);

    const destinationEntries = Object.values(LISTMONK_MIGRATION_DESTINATIONS);
    const destinationIds = new Set<number>(destinationEntries.map(dest => dest.id));
    const privateRequiredIds = new Set<number>([
        LISTMONK_MIGRATION_DESTINATIONS.suppressed.id,
        LISTMONK_MIGRATION_DESTINATIONS.partial.id,
        LISTMONK_MIGRATION_DESTINATIONS.holding.id,
    ]);

    for (const dest of destinationEntries) {
        const live = lists.find(entry => entry.id === dest.id);
        if (!live || live.name !== dest.name) {
            throw new Error(`Zero-email preflight failed: Listmonk List ${dest.id} ("${dest.name}") is missing or renamed`);
        }
        if (live.optin !== "single") {
            throw new Error(`Zero-email preflight failed: Listmonk List ${dest.id} ("${dest.name}") must use optin="single", got "${live.optin}"`);
        }
        if (privateRequiredIds.has(dest.id) && live.type !== "private") {
            throw new Error(`Zero-email preflight failed: Listmonk List ${dest.id} ("${dest.name}") must be type="private", got "${live.type}"`);
        }
    }

    const inactiveCampaignStatuses = new Set(["draft", "finished", "cancelled"]);
    const blockingCampaigns = campaigns.filter(
        campaign =>
            !inactiveCampaignStatuses.has(campaign.status.toLowerCase())
            && campaign.lists.some(listId => destinationIds.has(listId))
    );
    if (blockingCampaigns.length > 0) {
        throw new Error(
            `Zero-email preflight failed: ${blockingCampaigns.length} active/scheduled campaign(s) target migration lists`
        );
    }

    if (settings.smtpEnabledCount > 0) {
        throw new Error(
            `Zero-email preflight failed: ${settings.smtpEnabledCount} SMTP server(s) remain enabled in Listmonk; disable outbound SMTP before --apply`
        );
    }
    if (settings.sendOptinConfirmation) {
        throw new Error(
            "Zero-email preflight failed: app.send_optin_confirmation is enabled in Listmonk; disable it before --apply"
        );
    }
    if (settings.enabledMessengersCount > 0) {
        throw new Error(
            `Zero-email preflight failed: ${settings.enabledMessengersCount} messenger(s) remain enabled in Listmonk`
        );
    }

    return {
        verifiedLists: [...destinationIds].sort((a, b) => a - b),
        smtpEnabledCount: settings.smtpEnabledCount,
        sendOptinConfirmation: settings.sendOptinConfirmation,
        enabledMessengersCount: settings.enabledMessengersCount,
        blockingCampaignCount: blockingCampaigns.length,
    };
}

/** Applies an already-reviewed plan. Callers must gate this behind explicit CLI confirmation. */
export async function applyBrevoListmonkMigrationPlan(candidates: MigrationCandidate[], client: ListmonkClient): Promise<AppliedMigrationResult[]> {
    const outcomes: AppliedMigrationResult[] = [];
    for (const candidate of candidates) {
        try {
            const existing = await client.findByEmail(candidate.email);
            if (existing && !owned(existing)) {
                reportListmonkReconciliationIssue({ type: existing.attribs?.sync_owner ? "ownership_conflict" : "ownership_marker_missing", email: candidate.email, detail: "Historical migration will not claim an existing Listmonk contact" });
                outcomes.push({ fingerprint: candidate.fingerprint, classification: candidate.classification, result: "skipped_unowned" });
                continue;
            }
            if (candidate.classification === "suppressed") {
                if (!existing) {
                    await client.upsert(
                        { email: candidate.email, name: candidateName(candidate), status: "blocklisted", lists: [5], attribs: mappedAttributes(candidate) },
                        { preconfirmSubscriptions: true }
                    );
                } else {
                    await client.blocklist(existing);
                    await client.addToList(existing, 5);
                }
                outcomes.push({ fingerprint: candidate.fingerprint, classification: candidate.classification, result: "blocklisted" });
                continue;
            }
            if (["blocklisted", "blocked", "blocklist"].includes(existing?.status?.toLowerCase() || "")) {
                outcomes.push({ fingerprint: candidate.fingerprint, classification: candidate.classification, result: "skipped_blocklisted" });
                continue;
            }
            const result = await client.upsert({
                email: candidate.email,
                name: candidateName(candidate),
                status: "enabled",
                lists: candidate.targetLists,
                attribs: mappedAttributes(candidate),
            }, { removeListIds: removeListsFor(candidate.targetLists), requiredSyncOwner: "energdive", preconfirmSubscriptions: true });
            outcomes.push({ fingerprint: candidate.fingerprint, classification: candidate.classification, result: result.action });
        } catch (error) {
            reportListmonkReconciliationIssue({ type: "sync_failed", email: candidate.email, detail: error instanceof Error ? error.name : "unknown_error" });
            outcomes.push({ fingerprint: candidate.fingerprint, classification: candidate.classification, result: "failed", detail: error instanceof Error ? error.name : "unknown_error" });
        }
    }
    return outcomes;
}

export function sha256(value: string | Buffer): string {
    return createHash("sha256").update(value).digest("hex");
}
