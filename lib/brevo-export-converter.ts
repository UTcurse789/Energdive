import {
    LISTMONK_MIGRATION_DESTINATIONS,
    sha256,
    validateMigrationListFixtures,
    type BrevoListmonkMigrationSnapshot,
    type CanonicalMigrationProfile,
    type HistoricalBrevoContact,
    type MigrationListFixture,
} from "./brevo-listmonk-migration";
import { normalizeListmonkEmail, normalizeListmonkFrequency } from "./listmonk";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const KNOWN_BREVO_CHANNELS = new Set([
    "email_marketing",
    "email_transactional",
    "sms",
    "sms_marketing",
    "whatsapp",
    "push",
]);

export type BrevoListSourceId = 7 | 8 | 21 | 24;

export interface CsvParseDiagnostics {
    fileLabel: string;
    rowsRead: number;
    validRows: number;
    invalidEmails: number;
    dummyPhoneEmails: number;
    unmappedColumns: string[];
}

export interface MalformedSyntaxDiagnostic {
    fileLabel: string;
    rowNumber: number;
    column: string;
    reason: string;
}

export interface BrevoExportConverterInputs {
    list7Csv?: string;
    list8Csv?: string;
    list21Csv?: string;
    list24Csv?: string;
    suppressionsCsv?: string;
    canonicalProfilesCsv?: string;
    canonicalConsentCsv?: string;
    localSuppressionsCsv?: string;
    listFixtures?: MigrationListFixture[];
}

export interface ConversionSummary {
    generatedAt: string;
    manifestSha256: string;
    filesProcessed: CsvParseDiagnostics[];
    counts: {
        brevoTotalRows: number;
        brevoUniqueContacts: number;
        brevoDuplicateRowsCollapsed: number;
        canonicalProfileRows: number;
        canonicalUniqueProfiles: number;
        canonicalDuplicateRowsCollapsed: number;
        canonicalProfileConflicts: number;
        canonicalConsentRows: number;
        canonicalConsentUniqueEmails: number;
        canonicalConsentTrue: number;
        canonicalConsentFalse: number;
        canonicalConsentUnknown: number;
        canonicalConsentConflicts: number;
        canonicalConsentUnmatchedToBrevo: number;
        localSuppressionRows: number;
        localSuppressionUniqueEmails: number;
        localSuppressionSkippedFalse: number;
    };
    suppressions: {
        list8Contacts: number;
        emailMarketingBlocklisted: number;
        unsubDatePopulated: number;
        bounced: number;
        complained: number;
        localSuppressed: number;
        canonicalOptedOut: number;
        totalUniqueSuppressedCandidates: number;
    };
    consentAudit: {
        doubleOptInYes: number;
        doubleOptInNo: number;
        doubleOptInBlank: number;
        brevoOptInPopulated: number;
        brevoOptInBlank: number;
        subscribedEmailMarketing: number;
        verifiedMarketingConsentTrue: number;
        verifiedMarketingConsentFalse: number;
        marketingConsentUnknown: number;
    };
    channels: {
        subscribedChannelCounts: Record<string, number>;
        blocklistedChannelCounts: Record<string, number>;
        unknownChannels: Record<string, number>;
        nonEmailBlocklistOnlyContacts: number;
        malformedChannelSyntax: MalformedSyntaxDiagnostic[];
    };
    diagnostics: {
        malformedListIds: MalformedSyntaxDiagnostic[];
        sourceListIdMissingFromMetadataCount: number;
        unsupportedFrequencyValues: Record<string, number>;
        doubleOptInInvalidValues: MalformedSyntaxDiagnostic[];
        doubleOptInConflicts: number;
        canonicalConsentConflictsWithProfile: number;
    };
}

export class CsvConversionError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CsvConversionError";
    }
}

/**
 * Parses RFC-4180 CSV text (including UTF-8 BOM, CRLF/LF, quoted commas,
 * embedded newlines, and escaped "" quotes) without external dependencies.
 */
export function parseCsvRecords(content: string, fileLabel: string): { headers: string[]; rows: Array<{ rowNumber: number; values: string[] }> } {
    const clean = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const records: Array<{ startLine: number; fields: string[] }> = [];
    let currentFields: string[] = [];
    let currentField = "";
    let inQuotes = false;
    let fieldStart = true;
    let lineNumber = 1;
    let recordStartLine = 1;

    for (let index = 0; index < clean.length; index += 1) {
        const char = clean[index];
        const next = clean[index + 1];

        if (inQuotes) {
            if (char === '"') {
                if (next === '"') {
                    currentField += '"';
                    index += 1;
                } else {
                    inQuotes = false;
                }
            } else {
                if (char === "\n") lineNumber += 1;
                currentField += char;
            }
            continue;
        }

        if (fieldStart && char === '"') {
            inQuotes = true;
            fieldStart = false;
            continue;
        }

        if (char === ",") {
            currentFields.push(currentField);
            currentField = "";
            fieldStart = true;
            continue;
        }

        if (char === "\r" || char === "\n") {
            if (char === "\r" && next === "\n") index += 1;
            currentFields.push(currentField);
            if (!(currentFields.length === 1 && currentFields[0] === "")) {
                records.push({ startLine: recordStartLine, fields: currentFields });
            }
            currentFields = [];
            currentField = "";
            fieldStart = true;
            lineNumber += 1;
            recordStartLine = lineNumber;
            continue;
        }

        currentField += char;
        fieldStart = false;
    }

    if (inQuotes) {
        throw new CsvConversionError(`${fileLabel}: Unclosed quoted field starting at line ${recordStartLine}`);
    }
    if (!fieldStart || currentFields.length > 0 || currentField.length > 0) {
        currentFields.push(currentField);
        if (!(currentFields.length === 1 && currentFields[0] === "")) {
            records.push({ startLine: recordStartLine, fields: currentFields });
        }
    }

    if (records.length === 0) {
        throw new CsvConversionError(`${fileLabel}: CSV is empty and has no header row`);
    }

    const headers = records[0].fields.map(header => header.trim());
    if (headers.some(header => !header)) {
        throw new CsvConversionError(`${fileLabel}: CSV header row contains an empty column name`);
    }

    const rows: Array<{ rowNumber: number; values: string[] }> = [];
    for (let index = 1; index < records.length; index += 1) {
        const record = records[index];
        if (record.fields.length !== headers.length) {
            throw new CsvConversionError(
                `${fileLabel}: Row ${record.startLine} has ${record.fields.length} columns, expected ${headers.length}`
            );
        }
        rows.push({ rowNumber: record.startLine, values: record.fields });
    }
    return { headers, rows };
}

type ColumnSpec<Key extends string> = {
    key: Key;
    aliases: string[];
    required?: boolean;
};

type ResolvedColumns<Key extends string> = {
    indexByKey: Partial<Record<Key, number>>;
    unmappedColumns: string[];
};

function resolveColumns<Key extends string>(
    headers: string[],
    specs: Array<ColumnSpec<Key>>,
    fileLabel: string
): ResolvedColumns<Key> {
    const aliasToSpec = new Map<string, ColumnSpec<Key>>();
    for (const spec of specs) {
        for (const alias of spec.aliases) {
            aliasToSpec.set(alias.toLowerCase(), spec);
        }
    }

    const seenHeaders = new Map<string, number>();
    const indexByKey: Partial<Record<Key, number>> = {};
    const matchedHeadersByKey = new Map<Key, string[]>();
    const unmappedColumns: string[] = [];

    headers.forEach((rawHeader, index) => {
        const normalized = rawHeader.trim().toLowerCase();
        if (seenHeaders.has(normalized)) {
            throw new CsvConversionError(`${fileLabel}: Duplicate CSV header "${rawHeader}"`);
        }
        seenHeaders.set(normalized, index);
        const spec = aliasToSpec.get(normalized);
        if (!spec) {
            unmappedColumns.push(rawHeader);
            return;
        }
        const matched = matchedHeadersByKey.get(spec.key) || [];
        matched.push(rawHeader);
        matchedHeadersByKey.set(spec.key, matched);
        if (matched.length > 1) {
            throw new CsvConversionError(
                `${fileLabel}: Ambiguous columns for "${spec.key}": ${matched.join(", ")}`
            );
        }
        indexByKey[spec.key] = index;
    });

    const missing = specs.filter(spec => spec.required && indexByKey[spec.key] === undefined).map(spec => spec.key);
    if (missing.length > 0) {
        throw new CsvConversionError(`${fileLabel}: Missing required column(s): ${missing.join(", ")}`);
    }

    return { indexByKey, unmappedColumns };
}

function cell(row: string[], index: number | undefined): string {
    return index === undefined ? "" : (row[index] ?? "").trim();
}

function parseStrictBoolean(value: string): boolean | undefined {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return undefined;
    if (["true", "1", "yes", "t", "y"].includes(normalized)) return true;
    if (["false", "0", "no", "f", "n"].includes(normalized)) return false;
    return undefined;
}

function parseYesNo(value: string): boolean | undefined {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return undefined;
    if (normalized === "yes" || normalized === "true" || normalized === "1") return true;
    if (normalized === "no" || normalized === "false" || normalized === "0") return false;
    return undefined;
}

const BOOLEAN_LIKE_TOKENS = new Set(["true", "false", "yes", "no", "0", "1"]);

function parseBracketedItems(trimmed: string, label: string): { items: unknown[]; malformed?: string } {
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
        return { items: [], malformed: `unclosed or non-array bracketed ${label} value` };
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return { items: [] };

    if (inner.includes("|")) {
        const parts = inner.split("|").map(part => part.trim());
        const items: string[] = [];
        for (const part of parts) {
            if (!part) return { items: [], malformed: `empty entry in pipe-delimited ${label} array` };
            if ((part.startsWith("'") && part.endsWith("'")) || (part.startsWith('"') && part.endsWith('"'))) {
                const quote = part[0];
                const unquoted = part.slice(1, -1).trim();
                if (!unquoted || unquoted.includes(quote) || /[\[\]{},]/.test(unquoted)) {
                    return { items: [], malformed: `invalid quoted element in pipe-delimited ${label} array` };
                }
                items.push(unquoted);
            } else {
                if (/["'[\]{},]/.test(part)) {
                    return { items: [], malformed: `invalid element in pipe-delimited ${label} array` };
                }
                items.push(part);
            }
        }
        return { items };
    }

    try {
        const jsonCandidate = trimmed.includes("'") && !trimmed.includes('"') ? trimmed.replace(/'/g, '"') : trimmed;
        const parsed = JSON.parse(jsonCandidate);
        if (!Array.isArray(parsed)) {
            return { items: [], malformed: `JSON ${label} value is not an array` };
        }
        return { items: parsed };
    } catch {
        return { items: [], malformed: `invalid JSON ${label} array syntax` };
    }
}

function parseChannelArray(raw: string): { channels: string[]; malformed?: string } {
    const trimmed = raw.trim();
    if (!trimmed) return { channels: [] };
    if (BOOLEAN_LIKE_TOKENS.has(trimmed.toLowerCase())) {
        return { channels: [], malformed: "expected channel array, got boolean-like scalar" };
    }

    let tokens: string[] = [];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        const bracketed = parseBracketedItems(trimmed, "channel");
        if (bracketed.malformed) return { channels: [], malformed: bracketed.malformed };
        for (const entry of bracketed.items) {
            if (typeof entry !== "string" || !entry.trim()) {
                return { channels: [], malformed: "channel array contains non-string or empty element" };
            }
            const normalized = entry.trim().toLowerCase();
            if (BOOLEAN_LIKE_TOKENS.has(normalized)) {
                return { channels: [], malformed: "channel array contains boolean-like element" };
            }
            tokens.push(normalized);
        }
    } else {
        if (/["'[\]{}]/.test(trimmed)) {
            return { channels: [], malformed: "unexpected quote or bracket characters in channel list" };
        }
        tokens = trimmed.split(/[,;|]/).map(item => item.trim().toLowerCase());
        if (tokens.some(token => !token || BOOLEAN_LIKE_TOKENS.has(token))) {
            return { channels: [], malformed: "empty or boolean-like entry in channel list" };
        }
    }

    return { channels: [...new Set(tokens)] };
}

function parseListIdArray(raw: string): { listIds: number[]; malformed?: string } {
    const trimmed = raw.trim();
    if (!trimmed) return { listIds: [] };

    let rawItems: unknown[];
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        const bracketed = parseBracketedItems(trimmed, "_listIds");
        if (bracketed.malformed) return { listIds: [], malformed: bracketed.malformed };
        rawItems = bracketed.items;
    } else {
        if (/["'[\]{}]/.test(trimmed)) {
            return { listIds: [], malformed: "unexpected quote or bracket characters in _listIds" };
        }
        rawItems = trimmed.split(/[,;|]/).map(item => item.trim());
    }

    const parsedIds: number[] = [];
    for (const item of rawItems) {
        const numeric = typeof item === "number" ? item : typeof item === "string" && /^\d+$/.test(item.trim()) ? Number(item.trim()) : NaN;
        if (!Number.isInteger(numeric) || numeric <= 0) {
            return { listIds: [], malformed: "non-positive or non-integer list ID" };
        }
        parsedIds.push(numeric);
    }
    return { listIds: [...new Set(parsedIds)] };
}

function parsePgOrJsonStringArray(raw: string, column: string, fileLabel: string, rowNumber: number): string[] {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "{}" || trimmed === "[]") return [];

    if (trimmed.startsWith("[")) {
        try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
                return parsed.map(item => String(item).trim()).filter(Boolean);
            }
        } catch {
            throw new CsvConversionError(`${fileLabel}: Row ${rowNumber} column "${column}" has invalid JSON array`);
        }
        throw new CsvConversionError(`${fileLabel}: Row ${rowNumber} column "${column}" must be an array`);
    }

    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        const inner = trimmed.slice(1, -1);
        const items: string[] = [];
        let current = "";
        let inQuotes = false;
        for (let index = 0; index < inner.length; index += 1) {
            const char = inner[index];
            if (inQuotes) {
                if (char === "\\" && index + 1 < inner.length) {
                    current += inner[index + 1];
                    index += 1;
                } else if (char === '"') {
                    inQuotes = false;
                } else {
                    current += char;
                }
            } else if (char === '"') {
                inQuotes = true;
            } else if (char === ",") {
                if (current.trim()) items.push(current.trim());
                current = "";
            } else {
                current += char;
            }
        }
        if (inQuotes) {
            throw new CsvConversionError(`${fileLabel}: Row ${rowNumber} column "${column}" has unclosed Postgres array quote`);
        }
        if (current.trim()) items.push(current.trim());
        return items.filter(item => item.toUpperCase() !== "NULL");
    }

    return trimmed.split(/[,;]/).map(item => item.trim()).filter(Boolean);
}

function classifyEmail(raw: string): { valid: true; email: string } | { valid: false; reason: "dummy_phone" | "invalid" } {
    const email = normalizeListmonkEmail(raw);
    if (!email || !EMAIL_RE.test(email)) return { valid: false, reason: "invalid" };
    if (email.endsWith("@phone.energdive.com")) return { valid: false, reason: "dummy_phone" };
    return { valid: true, email };
}

type BrevoAccumulator = {
    email: string;
    listIds: Set<number>;
    brevoListIdsMetadata: Set<number>;
    subscribedChannels: Set<string>;
    blocklistedChannels: Set<string>;
    emailBlacklisted: boolean;
    bounced: boolean;
    complained: boolean;
    name?: string;
    source?: string;
    attributes: Record<string, unknown>;
    doubleOptIn?: boolean;
    doubleOptInConflict: boolean;
    optInValues: string[];
};

const BREVO_STRING_ATTRIBUTES: Array<{ colKey: BrevoColumnKey; attrName: string }> = [
    { colKey: "FIRSTNAME", attrName: "FIRSTNAME" },
    { colKey: "LASTNAME", attrName: "LASTNAME" },
    { colKey: "PREFERENCE", attrName: "PREFERENCE" },
    { colKey: "FREQUENCY", attrName: "FREQUENCY" },
    { colKey: "INDUSTRY", attrName: "INDUSTRY" },
    { colKey: "SUB_INDUSTRY", attrName: "SUB_INDUSTRY" },
    { colKey: "COMMUNITY", attrName: "COMMUNITY" },
    { colKey: "SUB_COMMUNITY", attrName: "SUB_COMMUNITY" },
    { colKey: "SOURCE", attrName: "SOURCE" },
    { colKey: "MEMBERSHIP_ID", attrName: "MEMBERSHIP_ID" },
    { colKey: "VERIFICATION_STATUS", attrName: "VERIFICATION_STATUS" },
    { colKey: "UNSUB_DATE", attrName: "UNSUB_DATE" },
    { colKey: "UNSUB_REASON", attrName: "UNSUB_REASON" },
];

type BrevoColumnKey =
    | "EMAIL"
    | "DOUBLE_OPT_IN"
    | "OPT_IN"
    | "SUBSCRIBED"
    | "BLOCKLISTED_CHANNELS"
    | "LIST_IDS"
    | "UNSUB_DATE"
    | "UNSUB_REASON"
    | "FIRSTNAME"
    | "LASTNAME"
    | "NAME"
    | "PREFERENCE"
    | "FREQUENCY"
    | "INDUSTRY"
    | "SUB_INDUSTRY"
    | "COMMUNITY"
    | "SUB_COMMUNITY"
    | "SOURCE"
    | "MEMBERSHIP_ID"
    | "VERIFICATION_STATUS"
    | "BOUNCED"
    | "COMPLAINED"
    | "EMAIL_BLACKLISTED";

const BREVO_COLUMNS: Array<ColumnSpec<BrevoColumnKey>> = [
    { key: "EMAIL", aliases: ["EMAIL"], required: true },
    { key: "DOUBLE_OPT_IN", aliases: ["DOUBLE_OPT-IN", "DOUBLE_OPT_IN"] },
    { key: "OPT_IN", aliases: ["OPT_IN"] },
    { key: "SUBSCRIBED", aliases: ["_SUBSCRIBED"] },
    { key: "BLOCKLISTED_CHANNELS", aliases: ["_BLOCKLISTED"] },
    { key: "LIST_IDS", aliases: ["_listIds", "LIST_IDS"] },
    { key: "UNSUB_DATE", aliases: ["UNSUB_DATE"] },
    { key: "UNSUB_REASON", aliases: ["UNSUB_REASON"] },
    { key: "FIRSTNAME", aliases: ["FIRSTNAME"] },
    { key: "LASTNAME", aliases: ["LASTNAME"] },
    { key: "NAME", aliases: ["NAME"] },
    { key: "PREFERENCE", aliases: ["PREFERENCE"] },
    { key: "FREQUENCY", aliases: ["FREQUENCY"] },
    { key: "INDUSTRY", aliases: ["INDUSTRY"] },
    { key: "SUB_INDUSTRY", aliases: ["SUB_INDUSTRY"] },
    { key: "COMMUNITY", aliases: ["COMMUNITY"] },
    { key: "SUB_COMMUNITY", aliases: ["SUB_COMMUNITY"] },
    { key: "SOURCE", aliases: ["SOURCE"] },
    { key: "MEMBERSHIP_ID", aliases: ["MEMBERSHIP", "MEMBERSHIP_ID"] },
    { key: "VERIFICATION_STATUS", aliases: ["VERIFICATION_STATUS"] },
    { key: "BOUNCED", aliases: ["BOUNCED"] },
    { key: "COMPLAINED", aliases: ["COMPLAINED"] },
    { key: "EMAIL_BLACKLISTED", aliases: ["EMAIL_BLACKLISTED", "EMAIL_BLACKLIST", "BLOCKLISTED"] },
];

type SuppressionColumnKey = "EMAIL" | "BOUNCED" | "COMPLAINED" | "EMAIL_BLACKLISTED" | "UNSUB_DATE" | "SUPPRESSION_TYPE";
const SUPPRESSION_COLUMNS: Array<ColumnSpec<SuppressionColumnKey>> = [
    { key: "EMAIL", aliases: ["EMAIL"], required: true },
    { key: "BOUNCED", aliases: ["BOUNCED"] },
    { key: "COMPLAINED", aliases: ["COMPLAINED"] },
    { key: "EMAIL_BLACKLISTED", aliases: ["EMAIL_BLACKLISTED", "EMAIL_BLACKLIST", "BLOCKLISTED"] },
    { key: "UNSUB_DATE", aliases: ["UNSUB_DATE"] },
    { key: "SUPPRESSION_TYPE", aliases: ["SUPPRESSION_TYPE", "EVENT_TYPE"] },
];

type CanonicalProfileColumnKey =
    | "email"
    | "first_name"
    | "last_name"
    | "onboarding_completed"
    | "verification_status"
    | "content_digest_opted_out"
    | "preferred_frequency"
    | "preferred_formats"
    | "industries"
    | "sub_industries"
    | "communities"
    | "sub_communities"
    | "membership_id"
    | "source"
    | "marketing_consent";

const CANONICAL_PROFILE_COLUMNS: Array<ColumnSpec<CanonicalProfileColumnKey>> = [
    { key: "email", aliases: ["email"], required: true },
    { key: "first_name", aliases: ["first_name"] },
    { key: "last_name", aliases: ["last_name"] },
    { key: "onboarding_completed", aliases: ["onboarding_completed"], required: true },
    { key: "verification_status", aliases: ["verification_status"], required: true },
    { key: "content_digest_opted_out", aliases: ["content_digest_opted_out"], required: true },
    { key: "preferred_frequency", aliases: ["preferred_frequency"] },
    { key: "preferred_formats", aliases: ["preferred_formats"] },
    { key: "industries", aliases: ["industries"] },
    { key: "sub_industries", aliases: ["sub_industries"] },
    { key: "communities", aliases: ["communities"] },
    { key: "sub_communities", aliases: ["sub_communities"] },
    { key: "membership_id", aliases: ["membership_id"] },
    { key: "source", aliases: ["source"] },
    { key: "marketing_consent", aliases: ["marketing_consent", "marketingConsent"] },
];

type CanonicalConsentColumnKey =
    | "email"
    | "marketing_consent"
    | "content_digest_opted_out"
    | "consent_source"
    | "opt_in_method"
    | "consent_purpose"
    | "consent_timestamp"
    | "consent_version";

const CANONICAL_CONSENT_COLUMNS: Array<ColumnSpec<CanonicalConsentColumnKey>> = [
    { key: "email", aliases: ["email"], required: true },
    { key: "marketing_consent", aliases: ["marketing_consent", "marketingConsent"], required: true },
    { key: "content_digest_opted_out", aliases: ["content_digest_opted_out", "opted_out"] },
    { key: "consent_source", aliases: ["consent_source", "source"] },
    { key: "opt_in_method", aliases: ["opt_in_method"] },
    { key: "consent_purpose", aliases: ["consent_purpose"] },
    { key: "consent_timestamp", aliases: ["consent_timestamp", "timestamp"] },
    { key: "consent_version", aliases: ["consent_version"] },
];

type LocalSuppressionColumnKey = "email" | "content_digest_opted_out";
const LOCAL_SUPPRESSION_COLUMNS: Array<ColumnSpec<LocalSuppressionColumnKey>> = [
    { key: "email", aliases: ["email"], required: true },
    { key: "content_digest_opted_out", aliases: ["content_digest_opted_out", "suppressed"] },
];

function getOrCreateBrevoAccumulator(map: Map<string, BrevoAccumulator>, email: string): BrevoAccumulator {
    let existing = map.get(email);
    if (!existing) {
        existing = {
            email,
            listIds: new Set<number>(),
            brevoListIdsMetadata: new Set<number>(),
            subscribedChannels: new Set<string>(),
            blocklistedChannels: new Set<string>(),
            emailBlacklisted: false,
            bounced: false,
            complained: false,
            attributes: {},
            doubleOptInConflict: false,
            optInValues: [],
        };
        map.set(email, existing);
    }
    return existing;
}

function setNonEmptyAttribute(target: Record<string, unknown>, key: string, value: string): void {
    if (!value) return;
    if (target[key] === undefined || target[key] === "") {
        target[key] = value;
    }
}

function requireStrictBoolean(raw: string, fileLabel: string, rowNumber: number, column: string): boolean {
    const parsed = parseStrictBoolean(raw);
    if (parsed === undefined) {
        throw new CsvConversionError(`${fileLabel}: Row ${rowNumber} column "${column}" has invalid boolean value`);
    }
    return parsed;
}

function recordChannelCounts(
    channels: string[],
    bucket: Record<string, number>,
    unknownBucket: Record<string, number>,
    targetSet: Set<string>
): void {
    for (const channel of channels) {
        targetSet.add(channel);
        bucket[channel] = (bucket[channel] || 0) + 1;
        if (!KNOWN_BREVO_CHANNELS.has(channel)) {
            unknownBucket[channel] = (unknownBucket[channel] || 0) + 1;
        }
    }
}

function parseBrevoListCsv(
    csvContent: string,
    fileLabel: string,
    sourceListId: BrevoListSourceId,
    accumulators: Map<string, BrevoAccumulator>,
    summary: ConversionSummary
): void {
    const parsed = parseCsvRecords(csvContent, fileLabel);
    const { indexByKey, unmappedColumns } = resolveColumns(parsed.headers, BREVO_COLUMNS, fileLabel);
    const diag: CsvParseDiagnostics = {
        fileLabel,
        rowsRead: parsed.rows.length,
        validRows: 0,
        invalidEmails: 0,
        dummyPhoneEmails: 0,
        unmappedColumns,
    };

    for (const row of parsed.rows) {
        const emailResult = classifyEmail(cell(row.values, indexByKey.EMAIL));
        if (!emailResult.valid) {
            if (emailResult.reason === "dummy_phone") diag.dummyPhoneEmails += 1;
            else diag.invalidEmails += 1;
            continue;
        }
        diag.validRows += 1;
        summary.counts.brevoTotalRows += 1;

        const acc = getOrCreateBrevoAccumulator(accumulators, emailResult.email);
        acc.listIds.add(sourceListId);

        const rawListIds = cell(row.values, indexByKey.LIST_IDS);
        if (rawListIds) {
            const parsedIds = parseListIdArray(rawListIds);
            if (parsedIds.malformed) {
                summary.diagnostics.malformedListIds.push({
                    fileLabel,
                    rowNumber: row.rowNumber,
                    column: "_listIds",
                    reason: parsedIds.malformed,
                });
            } else {
                if (!parsedIds.listIds.includes(sourceListId)) {
                    summary.diagnostics.sourceListIdMissingFromMetadataCount += 1;
                }
                for (const id of parsedIds.listIds) {
                    acc.brevoListIdsMetadata.add(id);
                    acc.listIds.add(id);
                }
            }
        }

        const rawSubscribed = cell(row.values, indexByKey.SUBSCRIBED);
        if (rawSubscribed) {
            const sub = parseChannelArray(rawSubscribed);
            if (sub.malformed) {
                summary.channels.malformedChannelSyntax.push({
                    fileLabel,
                    rowNumber: row.rowNumber,
                    column: "_SUBSCRIBED",
                    reason: sub.malformed,
                });
            } else {
                recordChannelCounts(sub.channels, summary.channels.subscribedChannelCounts, summary.channels.unknownChannels, acc.subscribedChannels);
            }
        }

        const rawBlocklisted = cell(row.values, indexByKey.BLOCKLISTED_CHANNELS);
        if (rawBlocklisted) {
            const blk = parseChannelArray(rawBlocklisted);
            if (blk.malformed) {
                summary.channels.malformedChannelSyntax.push({
                    fileLabel,
                    rowNumber: row.rowNumber,
                    column: "_BLOCKLISTED",
                    reason: blk.malformed,
                });
            } else {
                recordChannelCounts(blk.channels, summary.channels.blocklistedChannelCounts, summary.channels.unknownChannels, acc.blocklistedChannels);
                if (blk.channels.includes("email_marketing")) {
                    acc.emailBlacklisted = true;
                }
            }
        }

        const rawDoubleOptIn = cell(row.values, indexByKey.DOUBLE_OPT_IN);
        if (rawDoubleOptIn) {
            const doi = parseYesNo(rawDoubleOptIn);
            if (doi === undefined) {
                summary.diagnostics.doubleOptInInvalidValues.push({
                    fileLabel,
                    rowNumber: row.rowNumber,
                    column: "DOUBLE_OPT-IN",
                    reason: "unrecognized boolean/Yes-No value",
                });
            } else if (acc.doubleOptIn !== undefined && acc.doubleOptIn !== doi) {
                acc.doubleOptInConflict = true;
            } else {
                acc.doubleOptIn = doi;
            }
        }

        const rawOptIn = cell(row.values, indexByKey.OPT_IN);
        if (rawOptIn) {
            acc.optInValues.push(rawOptIn);
            setNonEmptyAttribute(acc.attributes, "OPT_IN", rawOptIn);
        }

        const rawEmailBlacklisted = cell(row.values, indexByKey.EMAIL_BLACKLISTED);
        if (rawEmailBlacklisted && requireStrictBoolean(rawEmailBlacklisted, fileLabel, row.rowNumber, "EMAIL_BLACKLISTED")) {
            acc.emailBlacklisted = true;
        }
        const rawBounced = cell(row.values, indexByKey.BOUNCED);
        if (rawBounced && requireStrictBoolean(rawBounced, fileLabel, row.rowNumber, "BOUNCED")) {
            acc.bounced = true;
        }
        const rawComplained = cell(row.values, indexByKey.COMPLAINED);
        if (rawComplained && requireStrictBoolean(rawComplained, fileLabel, row.rowNumber, "COMPLAINED")) {
            acc.complained = true;
        }

        const rawName = cell(row.values, indexByKey.NAME);
        if (rawName && !acc.name) acc.name = rawName;
        const rawSource = cell(row.values, indexByKey.SOURCE);
        if (rawSource && !acc.source) acc.source = rawSource;

        for (const mapping of BREVO_STRING_ATTRIBUTES) {
            const val = cell(row.values, indexByKey[mapping.colKey]);
            if (val) {
                setNonEmptyAttribute(acc.attributes, mapping.attrName, val);
                if (mapping.attrName === "FREQUENCY" && normalizeListmonkFrequency(val) === undefined) {
                    summary.diagnostics.unsupportedFrequencyValues[val] = (summary.diagnostics.unsupportedFrequencyValues[val] || 0) + 1;
                }
            }
        }
    }

    summary.filesProcessed.push(diag);
}

function parseSuppressionsCsv(
    csvContent: string,
    fileLabel: string,
    accumulators: Map<string, BrevoAccumulator>,
    summary: ConversionSummary
): void {
    const parsed = parseCsvRecords(csvContent, fileLabel);
    const { indexByKey, unmappedColumns } = resolveColumns(parsed.headers, SUPPRESSION_COLUMNS, fileLabel);
    const diag: CsvParseDiagnostics = {
        fileLabel,
        rowsRead: parsed.rows.length,
        validRows: 0,
        invalidEmails: 0,
        dummyPhoneEmails: 0,
        unmappedColumns,
    };

    for (const row of parsed.rows) {
        const emailResult = classifyEmail(cell(row.values, indexByKey.EMAIL));
        if (!emailResult.valid) {
            if (emailResult.reason === "dummy_phone") diag.dummyPhoneEmails += 1;
            else diag.invalidEmails += 1;
            continue;
        }
        diag.validRows += 1;
        summary.counts.brevoTotalRows += 1;

        const acc = getOrCreateBrevoAccumulator(accumulators, emailResult.email);
        const bounced = cell(row.values, indexByKey.BOUNCED);
        if (bounced && requireStrictBoolean(bounced, fileLabel, row.rowNumber, "BOUNCED")) acc.bounced = true;

        const complained = cell(row.values, indexByKey.COMPLAINED);
        if (complained && requireStrictBoolean(complained, fileLabel, row.rowNumber, "COMPLAINED")) acc.complained = true;

        const blacklisted = cell(row.values, indexByKey.EMAIL_BLACKLISTED);
        if (blacklisted && requireStrictBoolean(blacklisted, fileLabel, row.rowNumber, "EMAIL_BLACKLISTED")) acc.emailBlacklisted = true;

        const unsubDate = cell(row.values, indexByKey.UNSUB_DATE);
        if (unsubDate) setNonEmptyAttribute(acc.attributes, "UNSUB_DATE", unsubDate);

        const supType = cell(row.values, indexByKey.SUPPRESSION_TYPE).toLowerCase();
        if (supType) {
            if (["bounce", "bounced", "hard_bounce", "soft_bounce"].includes(supType)) acc.bounced = true;
            else if (["complaint", "complained", "spam", "spam_complaint", "marked_as_spam"].includes(supType)) acc.complained = true;
            else if (["blocklist", "blocklisted", "blacklist", "blacklisted"].includes(supType)) acc.emailBlacklisted = true;
            else if (["unsubscribed", "unsubscribe", "list_8"].includes(supType)) acc.listIds.add(8);
            else throw new CsvConversionError(`${fileLabel}: Row ${row.rowNumber} has unrecognized SUPPRESSION_TYPE "${supType}"`);
        }
    }

    summary.filesProcessed.push(diag);
}

type CanonicalProfileState = {
    profile: CanonicalMigrationProfile;
    conflict: boolean;
};

function mergeStringArrays(existing: string[] | null | undefined, incoming: string[]): string[] | undefined {
    const merged = [...new Set([...(existing || []), ...incoming])];
    return merged.length > 0 ? merged : undefined;
}

function parseCanonicalProfilesCsv(
    csvContent: string,
    fileLabel: string,
    summary: ConversionSummary
): Map<string, CanonicalProfileState> {
    const parsed = parseCsvRecords(csvContent, fileLabel);
    const { indexByKey, unmappedColumns } = resolveColumns(parsed.headers, CANONICAL_PROFILE_COLUMNS, fileLabel);
    const diag: CsvParseDiagnostics = {
        fileLabel,
        rowsRead: parsed.rows.length,
        validRows: 0,
        invalidEmails: 0,
        dummyPhoneEmails: 0,
        unmappedColumns,
    };

    const byEmail = new Map<string, CanonicalProfileState>();
    for (const row of parsed.rows) {
        const emailResult = classifyEmail(cell(row.values, indexByKey.email));
        if (!emailResult.valid) {
            if (emailResult.reason === "dummy_phone") diag.dummyPhoneEmails += 1;
            else diag.invalidEmails += 1;
            continue;
        }
        diag.validRows += 1;
        summary.counts.canonicalProfileRows += 1;

        const onboardingCompleted = requireStrictBoolean(cell(row.values, indexByKey.onboarding_completed), fileLabel, row.rowNumber, "onboarding_completed");
        const verificationStatus = cell(row.values, indexByKey.verification_status);
        const optedOut = requireStrictBoolean(cell(row.values, indexByKey.content_digest_opted_out), fileLabel, row.rowNumber, "content_digest_opted_out");
        const rawMarketingConsent = cell(row.values, indexByKey.marketing_consent);
        const marketingConsent = rawMarketingConsent ? requireStrictBoolean(rawMarketingConsent, fileLabel, row.rowNumber, "marketing_consent") : undefined;

        const incoming: CanonicalMigrationProfile = {
            email: emailResult.email,
            ...(cell(row.values, indexByKey.first_name) ? { first_name: cell(row.values, indexByKey.first_name) } : {}),
            ...(cell(row.values, indexByKey.last_name) ? { last_name: cell(row.values, indexByKey.last_name) } : {}),
            onboarding_completed: onboardingCompleted,
            verification_status: verificationStatus,
            content_digest_opted_out: optedOut,
            ...(cell(row.values, indexByKey.preferred_frequency) ? { preferred_frequency: cell(row.values, indexByKey.preferred_frequency) } : {}),
            ...(cell(row.values, indexByKey.preferred_formats)
                ? { preferred_formats: parsePgOrJsonStringArray(cell(row.values, indexByKey.preferred_formats), "preferred_formats", fileLabel, row.rowNumber) }
                : {}),
            ...(cell(row.values, indexByKey.industries)
                ? { industries: parsePgOrJsonStringArray(cell(row.values, indexByKey.industries), "industries", fileLabel, row.rowNumber) }
                : {}),
            ...(cell(row.values, indexByKey.sub_industries)
                ? { sub_industries: parsePgOrJsonStringArray(cell(row.values, indexByKey.sub_industries), "sub_industries", fileLabel, row.rowNumber) }
                : {}),
            ...(cell(row.values, indexByKey.communities)
                ? { communities: parsePgOrJsonStringArray(cell(row.values, indexByKey.communities), "communities", fileLabel, row.rowNumber) }
                : {}),
            ...(cell(row.values, indexByKey.sub_communities)
                ? { sub_communities: parsePgOrJsonStringArray(cell(row.values, indexByKey.sub_communities), "sub_communities", fileLabel, row.rowNumber) }
                : {}),
            ...(cell(row.values, indexByKey.membership_id) ? { membership_id: cell(row.values, indexByKey.membership_id) } : {}),
            ...(cell(row.values, indexByKey.source) ? { source: cell(row.values, indexByKey.source) } : {}),
            ...(marketingConsent !== undefined ? { marketingConsent } : {}),
        };

        const existing = byEmail.get(emailResult.email);
        if (!existing) {
            byEmail.set(emailResult.email, { profile: incoming, conflict: false });
            continue;
        }

        const p = existing.profile;
        if (
            p.onboarding_completed !== incoming.onboarding_completed
            || p.verification_status !== incoming.verification_status
            || p.content_digest_opted_out !== incoming.content_digest_opted_out
            || (p.marketingConsent !== undefined && incoming.marketingConsent !== undefined && p.marketingConsent !== incoming.marketingConsent)
        ) {
            existing.conflict = true;
        }
        p.first_name = p.first_name || incoming.first_name;
        p.last_name = p.last_name || incoming.last_name;
        p.preferred_frequency = p.preferred_frequency || incoming.preferred_frequency;
        p.membership_id = p.membership_id || incoming.membership_id;
        p.source = p.source || incoming.source;
        p.preferred_formats = mergeStringArrays(p.preferred_formats, incoming.preferred_formats || []);
        p.industries = mergeStringArrays(p.industries, incoming.industries || []);
        p.sub_industries = mergeStringArrays(p.sub_industries, incoming.sub_industries || []);
        p.communities = mergeStringArrays(p.communities, incoming.communities || []);
        p.sub_communities = mergeStringArrays(p.sub_communities, incoming.sub_communities || []);
        if (incoming.content_digest_opted_out === true) p.content_digest_opted_out = true;
        if (p.marketingConsent === false || incoming.marketingConsent === false) p.marketingConsent = false;
        else if (incoming.marketingConsent === true) p.marketingConsent = true;
    }

    summary.filesProcessed.push(diag);
    summary.counts.canonicalUniqueProfiles = byEmail.size;
    summary.counts.canonicalDuplicateRowsCollapsed = summary.counts.canonicalProfileRows - byEmail.size;
    summary.counts.canonicalProfileConflicts = [...byEmail.values()].filter(entry => entry.conflict).length;
    return byEmail;
}

type CanonicalConsentState = {
    consent?: boolean;
    conflict: boolean;
    optedOut: boolean;
};

function parseCanonicalConsentCsv(
    csvContent: string,
    fileLabel: string,
    summary: ConversionSummary
): Map<string, CanonicalConsentState> {
    const parsed = parseCsvRecords(csvContent, fileLabel);
    const { indexByKey, unmappedColumns } = resolveColumns(parsed.headers, CANONICAL_CONSENT_COLUMNS, fileLabel);
    const diag: CsvParseDiagnostics = {
        fileLabel,
        rowsRead: parsed.rows.length,
        validRows: 0,
        invalidEmails: 0,
        dummyPhoneEmails: 0,
        unmappedColumns,
    };

    const byEmail = new Map<string, CanonicalConsentState>();
    for (const row of parsed.rows) {
        const emailResult = classifyEmail(cell(row.values, indexByKey.email));
        if (!emailResult.valid) {
            if (emailResult.reason === "dummy_phone") diag.dummyPhoneEmails += 1;
            else diag.invalidEmails += 1;
            continue;
        }
        diag.validRows += 1;
        summary.counts.canonicalConsentRows += 1;

        const rawConsent = cell(row.values, indexByKey.marketing_consent);
        const consent = rawConsent ? requireStrictBoolean(rawConsent, fileLabel, row.rowNumber, "marketing_consent") : undefined;
        const rawOptOut = cell(row.values, indexByKey.content_digest_opted_out);
        const optedOut = rawOptOut ? requireStrictBoolean(rawOptOut, fileLabel, row.rowNumber, "content_digest_opted_out") : false;

        const existing = byEmail.get(emailResult.email) || { optedOut: false, conflict: false };
        if (optedOut) existing.optedOut = true;

        if (consent !== undefined) {
            if (existing.consent !== undefined && existing.consent !== consent) {
                existing.conflict = true;
                existing.consent = false;
            } else if (!existing.conflict) {
                existing.consent = consent;
            }
        }
        byEmail.set(emailResult.email, existing);
    }

    summary.filesProcessed.push(diag);
    summary.counts.canonicalConsentUniqueEmails = byEmail.size;
    for (const state of byEmail.values()) {
        if (state.conflict) summary.counts.canonicalConsentConflicts += 1;
        if (state.optedOut || state.consent === false) summary.counts.canonicalConsentFalse += 1;
        else if (state.consent === true) summary.counts.canonicalConsentTrue += 1;
        else summary.counts.canonicalConsentUnknown += 1;
    }
    return byEmail;
}

function parseLocalSuppressionsCsv(
    csvContent: string,
    fileLabel: string,
    summary: ConversionSummary
): Set<string> {
    const parsed = parseCsvRecords(csvContent, fileLabel);
    const { indexByKey, unmappedColumns } = resolveColumns(parsed.headers, LOCAL_SUPPRESSION_COLUMNS, fileLabel);
    const diag: CsvParseDiagnostics = {
        fileLabel,
        rowsRead: parsed.rows.length,
        validRows: 0,
        invalidEmails: 0,
        dummyPhoneEmails: 0,
        unmappedColumns,
    };

    const emails = new Set<string>();
    for (const row of parsed.rows) {
        const emailResult = classifyEmail(cell(row.values, indexByKey.email));
        if (!emailResult.valid) {
            if (emailResult.reason === "dummy_phone") diag.dummyPhoneEmails += 1;
            else diag.invalidEmails += 1;
            continue;
        }
        diag.validRows += 1;
        summary.counts.localSuppressionRows += 1;

        const rawOptOut = cell(row.values, indexByKey.content_digest_opted_out);
        if (rawOptOut && !requireStrictBoolean(rawOptOut, fileLabel, row.rowNumber, "content_digest_opted_out")) {
            summary.counts.localSuppressionSkippedFalse += 1;
            continue;
        }
        emails.add(emailResult.email);
    }

    summary.filesProcessed.push(diag);
    summary.counts.localSuppressionUniqueEmails = emails.size;
    return emails;
}

export function convertBrevoExportsToSnapshot(inputs: BrevoExportConverterInputs): {
    snapshot: BrevoListmonkMigrationSnapshot;
    summary: ConversionSummary;
} {
    const listFixtures = inputs.listFixtures || Object.values(LISTMONK_MIGRATION_DESTINATIONS);
    validateMigrationListFixtures(listFixtures);

    const summary: ConversionSummary = {
        generatedAt: new Date().toISOString(),
        manifestSha256: "",
        filesProcessed: [],
        counts: {
            brevoTotalRows: 0,
            brevoUniqueContacts: 0,
            brevoDuplicateRowsCollapsed: 0,
            canonicalProfileRows: 0,
            canonicalUniqueProfiles: 0,
            canonicalDuplicateRowsCollapsed: 0,
            canonicalProfileConflicts: 0,
            canonicalConsentRows: 0,
            canonicalConsentUniqueEmails: 0,
            canonicalConsentTrue: 0,
            canonicalConsentFalse: 0,
            canonicalConsentUnknown: 0,
            canonicalConsentConflicts: 0,
            canonicalConsentUnmatchedToBrevo: 0,
            localSuppressionRows: 0,
            localSuppressionUniqueEmails: 0,
            localSuppressionSkippedFalse: 0,
        },
        suppressions: {
            list8Contacts: 0,
            emailMarketingBlocklisted: 0,
            unsubDatePopulated: 0,
            bounced: 0,
            complained: 0,
            localSuppressed: 0,
            canonicalOptedOut: 0,
            totalUniqueSuppressedCandidates: 0,
        },
        consentAudit: {
            doubleOptInYes: 0,
            doubleOptInNo: 0,
            doubleOptInBlank: 0,
            brevoOptInPopulated: 0,
            brevoOptInBlank: 0,
            subscribedEmailMarketing: 0,
            verifiedMarketingConsentTrue: 0,
            verifiedMarketingConsentFalse: 0,
            marketingConsentUnknown: 0,
        },
        channels: {
            subscribedChannelCounts: {},
            blocklistedChannelCounts: {},
            unknownChannels: {},
            nonEmailBlocklistOnlyContacts: 0,
            malformedChannelSyntax: [],
        },
        diagnostics: {
            malformedListIds: [],
            sourceListIdMissingFromMetadataCount: 0,
            unsupportedFrequencyValues: {},
            doubleOptInInvalidValues: [],
            doubleOptInConflicts: 0,
            canonicalConsentConflictsWithProfile: 0,
        },
    };

    const brevoAccumulators = new Map<string, BrevoAccumulator>();
    if (inputs.list7Csv !== undefined) parseBrevoListCsv(inputs.list7Csv, "brevo-list-7.csv", 7, brevoAccumulators, summary);
    if (inputs.list8Csv !== undefined) parseBrevoListCsv(inputs.list8Csv, "brevo-list-8.csv", 8, brevoAccumulators, summary);
    if (inputs.list21Csv !== undefined) parseBrevoListCsv(inputs.list21Csv, "brevo-list-21.csv", 21, brevoAccumulators, summary);
    if (inputs.list24Csv !== undefined) parseBrevoListCsv(inputs.list24Csv, "brevo-list-24.csv", 24, brevoAccumulators, summary);
    if (inputs.suppressionsCsv !== undefined) parseSuppressionsCsv(inputs.suppressionsCsv, "brevo-suppressions.csv", brevoAccumulators, summary);

    const canonicalProfilesByEmail = inputs.canonicalProfilesCsv !== undefined
        ? parseCanonicalProfilesCsv(inputs.canonicalProfilesCsv, "canonical-profiles.csv", summary)
        : new Map<string, CanonicalProfileState>();
    const canonicalConsentByEmail = inputs.canonicalConsentCsv !== undefined
        ? parseCanonicalConsentCsv(inputs.canonicalConsentCsv, "canonical-consent.csv", summary)
        : new Map<string, CanonicalConsentState>();
    const localSuppressedSet = inputs.localSuppressionsCsv !== undefined
        ? parseLocalSuppressionsCsv(inputs.localSuppressionsCsv, "local-suppressions.csv", summary)
        : new Set<string>();

    for (const [email, consentState] of canonicalConsentByEmail) {
        if (consentState.optedOut) {
            localSuppressedSet.add(email);
        }
        if (!brevoAccumulators.has(email) && !canonicalProfilesByEmail.has(email)) {
            summary.counts.canonicalConsentUnmatchedToBrevo += 1;
        }
        const profileState = canonicalProfilesByEmail.get(email);
        if (profileState) {
            const p = profileState.profile;
            if (consentState.optedOut) p.content_digest_opted_out = true;
            if (consentState.conflict || consentState.consent === false) {
                if (p.marketingConsent === true) summary.diagnostics.canonicalConsentConflictsWithProfile += 1;
                p.marketingConsent = false;
            } else if (consentState.consent === true && !consentState.optedOut && p.marketingConsent !== false) {
                p.marketingConsent = true;
            }
        }
    }

    const sortedBrevoEmails = [...brevoAccumulators.keys()].sort();
    const brevoContacts: HistoricalBrevoContact[] = [];

    for (const email of sortedBrevoEmails) {
        const acc = brevoAccumulators.get(email)!;
        const attributes: Record<string, unknown> = { ...acc.attributes };

        if (acc.brevoListIdsMetadata.size > 0) {
            attributes.BREVO_LIST_IDS = [...acc.brevoListIdsMetadata].sort((a, b) => a - b);
        }
        if (acc.subscribedChannels.size > 0) {
            attributes.BREVO_SUBSCRIBED_CHANNELS = [...acc.subscribedChannels].sort();
        }
        if (acc.blocklistedChannels.size > 0) {
            attributes.BREVO_BLOCKLISTED_CHANNELS = [...acc.blocklistedChannels].sort();
        }
        if (acc.doubleOptInConflict) {
            summary.diagnostics.doubleOptInConflicts += 1;
        } else if (acc.doubleOptIn !== undefined) {
            attributes.DOUBLE_OPT_IN = acc.doubleOptIn ? "Yes" : "No";
        }

        // Audit stats on Brevo consent/channel columns (never inferred as marketingConsent).
        if (acc.doubleOptIn === true) summary.consentAudit.doubleOptInYes += 1;
        else if (acc.doubleOptIn === false) summary.consentAudit.doubleOptInNo += 1;
        else summary.consentAudit.doubleOptInBlank += 1;

        if (acc.optInValues.length > 0) summary.consentAudit.brevoOptInPopulated += 1;
        else summary.consentAudit.brevoOptInBlank += 1;

        if (acc.subscribedChannels.has("email_marketing")) summary.consentAudit.subscribedEmailMarketing += 1;
        if (acc.blocklistedChannels.size > 0 && !acc.blocklistedChannels.has("email_marketing")) {
            summary.channels.nonEmailBlocklistOnlyContacts += 1;
        }

        // Option D: marketingConsent comes ONLY from independently verified canonical consent.
        const canonicalConsent = canonicalConsentByEmail.get(email);
        const profileConsent = canonicalProfilesByEmail.get(email)?.profile.marketingConsent;
        let verifiedConsent: boolean | undefined;

        if (canonicalConsent?.optedOut || canonicalConsent?.conflict || canonicalConsent?.consent === false || profileConsent === false) {
            verifiedConsent = false;
            summary.consentAudit.verifiedMarketingConsentFalse += 1;
        } else if (canonicalConsent?.consent === true || profileConsent === true) {
            verifiedConsent = true;
            summary.consentAudit.verifiedMarketingConsentTrue += 1;
        } else {
            summary.consentAudit.marketingConsentUnknown += 1;
        }

        const listIds = [...acc.listIds].sort((a, b) => a - b);
        const derivedName = acc.name
            || [attributes.FIRSTNAME, attributes.LASTNAME].map(v => typeof v === "string" ? v.trim() : "").filter(Boolean).join(" ")
            || undefined;

        const contact: HistoricalBrevoContact = {
            email,
            listIds,
            ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
            ...(acc.emailBlacklisted ? { emailBlacklisted: true } : {}),
            ...(acc.bounced ? { bounced: true } : {}),
            ...(acc.complained ? { complained: true } : {}),
            ...(derivedName ? { name: derivedName } : {}),
            ...(acc.source ? { source: acc.source } : {}),
            ...(verifiedConsent !== undefined ? { marketingConsent: verifiedConsent } : {}),
        };
        brevoContacts.push(contact);

        if (listIds.includes(8)) summary.suppressions.list8Contacts += 1;
        if (acc.emailBlacklisted) summary.suppressions.emailMarketingBlocklisted += 1;
        if (attributes.UNSUB_DATE) summary.suppressions.unsubDatePopulated += 1;
        if (acc.bounced) summary.suppressions.bounced += 1;
        if (acc.complained) summary.suppressions.complained += 1;
    }

    const sortedCanonicalEmails = [...canonicalProfilesByEmail.keys()].sort();
    const canonicalProfiles = sortedCanonicalEmails.map(email => canonicalProfilesByEmail.get(email)!.profile);
    const locallySuppressedEmails = [...localSuppressedSet].sort();

    summary.counts.brevoUniqueContacts = brevoContacts.length;
    summary.counts.brevoDuplicateRowsCollapsed = summary.counts.brevoTotalRows - brevoContacts.length;
    summary.suppressions.localSuppressed = locallySuppressedEmails.length;
    summary.suppressions.canonicalOptedOut = canonicalProfiles.filter(profile => profile.content_digest_opted_out === true).length;

    const canonicalOptOutEmails = new Set(
        canonicalProfiles.filter(profile => profile.content_digest_opted_out === true && profile.email).map(profile => profile.email!)
    );
    summary.suppressions.totalUniqueSuppressedCandidates = brevoContacts.filter(contact => {
        const attrs = contact.attributes || {};
        return localSuppressedSet.has(contact.email)
            || canonicalOptOutEmails.has(contact.email)
            || contact.emailBlacklisted === true
            || contact.bounced === true
            || contact.complained === true
            || Boolean(contact.listIds?.includes(8))
            || Boolean(attrs.UNSUB_DATE || attrs.BLOCKLISTED || attrs.EMAIL_BLACKLISTED);
    }).length;

    const snapshot: BrevoListmonkMigrationSnapshot = {
        version: 1,
        listFixtures,
        brevoContacts,
        ...(canonicalProfiles.length > 0 ? { canonicalProfiles } : {}),
        ...(locallySuppressedEmails.length > 0 ? { locallySuppressedEmails } : {}),
    };
    summary.manifestSha256 = sha256(`${JSON.stringify(snapshot, null, 2)}\n`);

    return { snapshot, summary };
}
