import assert from "node:assert/strict";
import test from "node:test";
import {
    convertBrevoExportsToSnapshot,
    CsvConversionError,
} from "./brevo-export-converter";
import {
    buildBrevoListmonkMigrationPlan,
    LISTMONK_MIGRATION_DESTINATIONS,
    sha256,
} from "./brevo-listmonk-migration";

const LIST_24_HEADER_LIST = [
    "EMAIL",
    "DOUBLE_OPT-IN",
    "OPT_IN",
    "_SUBSCRIBED",
    "_BLOCKLISTED",
    "_listIds",
    "UNSUB_DATE",
    "UNSUB_REASON",
    "FIRSTNAME",
    "LASTNAME",
    "PREFERENCE",
    "FREQUENCY",
    "INDUSTRY",
    "SUB_INDUSTRY",
    "COMMUNITY",
    "SUB_COMMUNITY",
    "SOURCE",
    "MEMBERSHIP",
] as const;

const LIST_24_HEADERS = LIST_24_HEADER_LIST.join(",");

function csvEscape(value: string): string {
    return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

function list24Row(values: Partial<Record<(typeof LIST_24_HEADER_LIST)[number], string>>, extraColumns: string[] = []): string {
    return [
        ...LIST_24_HEADER_LIST.map(header => csvEscape(values[header] || "")),
        ...extraColumns.map(csvEscape),
    ].join(",");
}

test("parses actual Brevo List #24 headers, preserves audit fields, and enforces Option D consent", () => {
    const list24Csv = "\uFEFF" + [
        LIST_24_HEADERS,
        // 1. Subscribed + DOUBLE_OPT-IN=Yes + blank OPT_IN, NO canonical consent => must stay unknown consent
        `reader.no-canonical@example.test,Yes,,["email_marketing"],,[24],,,Asha,Reader,"News Briefing, Insights",Daily x1,Power,Thermal,Solar,Utility Scale,website,EN-1001`,
        // 2. Subscribed + verified canonical consent => gets marketingConsent=true via canonical-consent.csv
        `READER.VERIFIED@example.test,No,true,email_marketing,,[24],,,Ravi,Member,"Insights",Weekly x1,Renewables,Wind,Wind,Onshore,subscribe_form,EN-1002`,
        // 3. email_marketing in _BLOCKLISTED + List 8 in _listIds + UNSUB_DATE => suppressed even if canonical consent exists
        `blocked.email@example.test,Yes,,[],"[""email_marketing""]","[24, 8]",2026-02-14,Too frequent,Mira,Blocked,Insights,Daily x1,,,,,Portal,EN-1003`,
        // 4. Non-email channel in _BLOCKLISTED => must NOT trigger email suppression
        `sms.only.blocked@example.test,No,,["email_marketing"],["sms"],24,,,Kiran,SmsBlocked,Insights,Daily x1,,,,,Portal,EN-1004`,
    ].join("\r\n");

    const canonicalConsentCsv = [
        "email,marketing_consent,content_digest_opted_out,consent_source,opt_in_method,consent_purpose,consent_timestamp",
        "reader.verified@example.test,true,false,subscribe_letterbox,checkbox,newsletter,2026-01-10T10:00:00Z",
        "blocked.email@example.test,true,false,subscribe_letterbox,checkbox,newsletter,2026-01-11T10:00:00Z",
    ].join("\n");

    const { snapshot, summary } = convertBrevoExportsToSnapshot({
        list24Csv,
        canonicalConsentCsv,
    });

    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.brevoContacts.length, 4);
    assert.equal(summary.manifestSha256, sha256(`${JSON.stringify(snapshot, null, 2)}\n`));

    const noCanonical = snapshot.brevoContacts.find(c => c.email === "reader.no-canonical@example.test")!;
    assert.equal(noCanonical.marketingConsent, undefined, "DOUBLE_OPT-IN=Yes and _SUBSCRIBED must not infer marketingConsent");
    assert.equal(noCanonical.attributes?.DOUBLE_OPT_IN, "Yes");
    assert.equal(noCanonical.attributes?.MEMBERSHIP_ID, "EN-1001");
    assert.deepEqual(noCanonical.attributes?.BREVO_SUBSCRIBED_CHANNELS, ["email_marketing"]);
    assert.deepEqual(noCanonical.attributes?.BREVO_LIST_IDS, [24]);
    assert.deepEqual(noCanonical.listIds, [24]);
    assert.equal(noCanonical.attributes?.PREFERENCE, "News Briefing, Insights");
    assert.equal(noCanonical.attributes?.FREQUENCY, "Daily x1");

    const verified = snapshot.brevoContacts.find(c => c.email === "reader.verified@example.test")!;
    assert.equal(verified.marketingConsent, true);
    assert.equal(verified.attributes?.OPT_IN, "true", "OPT_IN is preserved as an audit attribute");
    assert.equal(verified.attributes?.DOUBLE_OPT_IN, "No");
    assert.equal(verified.attributes?.MEMBERSHIP_ID, "EN-1002");

    const blocked = snapshot.brevoContacts.find(c => c.email === "blocked.email@example.test")!;
    assert.equal(blocked.emailBlacklisted, true);
    assert.deepEqual(blocked.listIds, [8, 24], "source List 24 and _listIds List 8 are unioned");
    assert.deepEqual(blocked.attributes?.BREVO_LIST_IDS, [8, 24]);
    assert.equal(blocked.attributes?.UNSUB_DATE, "2026-02-14");
    assert.equal(blocked.attributes?.UNSUB_REASON, "Too frequent");

    const smsOnly = snapshot.brevoContacts.find(c => c.email === "sms.only.blocked@example.test")!;
    assert.equal(smsOnly.emailBlacklisted, undefined, "sms in _BLOCKLISTED must not trigger email suppression");
    assert.deepEqual(smsOnly.attributes?.BREVO_BLOCKLISTED_CHANNELS, ["sms"]);
    assert.equal(summary.channels.nonEmailBlocklistOnlyContacts, 1);

    // Verify zero raw emails in redacted summary
    const serializedSummary = JSON.stringify(summary);
    for (const email of ["reader.no-canonical", "reader.verified", "blocked.email", "sms.only.blocked"]) {
        assert.equal(serializedSummary.includes(email), false);
    }

    // Verify compatibility with buildBrevoListmonkMigrationPlan
    const plan = buildBrevoListmonkMigrationPlan(snapshot, summary.manifestSha256);
    assert.equal(plan.candidates.find(c => c.email === "reader.no-canonical@example.test")?.classification, "unclassified");
    assert.equal(plan.candidates.find(c => c.email === "reader.verified@example.test")?.classification, "newsletter_only");
    assert.equal(plan.candidates.find(c => c.email === "blocked.email@example.test")?.classification, "suppressed");
    assert.equal(plan.candidates.find(c => c.email === "sms.only.blocked@example.test")?.classification, "unclassified");
});

test("merges duplicate emails across Lists 7, 8, 21, 24 and separate suppression/canonical exports safely", () => {
    const list7Csv = [
        "EMAIL,FIRSTNAME,LASTNAME,MEMBERSHIP_ID,SOURCE",
        "Member.One@example.test,Asha,Patel,MEM-77,Portal",
        "bad-email,,Invalid,,",
        "9876543210@phone.energdive.com,Dummy,Phone,,Portal",
    ].join("\n");

    const list24Csv = [
        LIST_24_HEADERS,
        // Duplicate with blank FIRSTNAME/MEMBERSHIP — must not overwrite MEM-77 or Asha
        list24Row({ EMAIL: "member.one@example.test", _SUBSCRIBED: '["email_marketing"]', _listIds: "[24]", INDUSTRY: "Power" }),
        list24Row({
            EMAIL: "partial.lead@example.test",
            _SUBSCRIBED: '["email_marketing"]',
            _listIds: "[21]",
            FIRSTNAME: "Meera",
            LASTNAME: "Lead",
            PREFERENCE: "Insights",
            FREQUENCY: "Daily x1",
            SOURCE: "Zoho Form",
        }),
    ].join("\n");

    const list21Csv = [
        "EMAIL,FIRSTNAME,SOURCE",
        "partial.lead@example.test,Meera,",
    ].join("\n");

    const list8Csv = [
        "EMAIL,UNSUB_DATE",
        "suppressed.list8@example.test,2026-01-15",
    ].join("\n");

    const suppressionsCsv = [
        "EMAIL,BOUNCED,COMPLAINED,SUPPRESSION_TYPE",
        "bounced.user@example.test,true,false,",
        "complained.user@example.test,,,spam_complaint",
    ].join("\n");

    const canonicalProfilesCsv = [
        "email,first_name,last_name,onboarding_completed,verification_status,content_digest_opted_out,preferred_frequency,preferred_formats,industries,communities,membership_id,source",
        `member.one@example.test,Asha,Patel,true,verified,false,Daily x1,"[""News Briefing"",""Insights""]","{Power,Renewables}",{Solar},MEM-77,website`,
    ].join("\n");

    const canonicalConsentCsv = [
        "email,marketing_consent,content_digest_opted_out",
        "member.one@example.test,true,false",
        "partial.lead@example.test,true,false",
        "partial.lead@example.test,false,false", // Conflicting consent fails closed to false
    ].join("\n");

    const localSuppressionsCsv = [
        "email,content_digest_opted_out",
        "local.unsub@example.test,true",
        "not.suppressed@example.test,false",
    ].join("\n");

    const { snapshot, summary } = convertBrevoExportsToSnapshot({
        list7Csv,
        list8Csv,
        list21Csv,
        list24Csv,
        suppressionsCsv,
        canonicalProfilesCsv,
        canonicalConsentCsv,
        localSuppressionsCsv,
    });

    const member = snapshot.brevoContacts.find(c => c.email === "member.one@example.test")!;
    assert.deepEqual(member.listIds, [7, 24]);
    assert.equal(member.attributes?.FIRSTNAME, "Asha");
    assert.equal(member.attributes?.MEMBERSHIP_ID, "MEM-77");
    assert.equal(member.marketingConsent, true);

    const canonicalMember = snapshot.canonicalProfiles?.find(p => p.email === "member.one@example.test");
    assert.ok(canonicalMember);
    assert.equal(canonicalMember.marketingConsent, true);
    assert.deepEqual(canonicalMember.preferred_formats, ["News Briefing", "Insights"]);
    assert.deepEqual(canonicalMember.industries, ["Power", "Renewables"]);
    assert.deepEqual(canonicalMember.communities, ["Solar"]);

    const partial = snapshot.brevoContacts.find(c => c.email === "partial.lead@example.test")!;
    assert.equal(partial.marketingConsent, false, "conflicting canonical consent fails closed");
    assert.equal(summary.counts.canonicalConsentConflicts, 1);

    assert.deepEqual(snapshot.locallySuppressedEmails, ["local.unsub@example.test"]);
    assert.equal(summary.counts.localSuppressionSkippedFalse, 1);
    assert.equal(summary.suppressions.bounced, 1);
    assert.equal(summary.suppressions.complained, 1);
    assert.equal(summary.suppressions.list8Contacts, 1);
    assert.equal(summary.counts.brevoDuplicateRowsCollapsed, 2);

    const plan = buildBrevoListmonkMigrationPlan(snapshot, summary.manifestSha256);
    assert.equal(plan.candidates.find(c => c.email === "member.one@example.test")?.classification, "registered");
    assert.equal(plan.candidates.find(c => c.email === "partial.lead@example.test")?.classification, "partial");
    assert.equal(plan.candidates.find(c => c.email === "bounced.user@example.test")?.classification, "suppressed");
    assert.equal(plan.candidates.find(c => c.email === "complained.user@example.test")?.classification, "suppressed");
});

test("reports unknown channels, malformed channel syntax, unmapped columns, and rejects missing/ambiguous headers", () => {
    const cleanMalformedCsv = [
        `${LIST_24_HEADERS},EXTRA_INTERNAL_COL`,
        list24Row(
            {
                EMAIL: "a@example.test",
                "DOUBLE_OPT-IN": "Maybe",
                _SUBSCRIBED: "fax_legacy",
                _BLOCKLISTED: "true",
                _listIds: "not-an-id",
                FIRSTNAME: "A",
                LASTNAME: "B",
                FREQUENCY: "Monthly x1",
            },
            ["extra"]
        ),
        list24Row(
            {
                EMAIL: "b@example.test",
                "DOUBLE_OPT-IN": "Yes",
                _SUBSCRIBED: '["email_marketing","sms"]',
                _BLOCKLISTED: "[unclosed",
                _listIds: "[24]",
                FIRSTNAME: "C",
                LASTNAME: "D",
                FREQUENCY: "Daily x1",
            },
            ["extra"]
        ),
    ].join("\n");

    const { summary } = convertBrevoExportsToSnapshot({ list24Csv: cleanMalformedCsv });
    assert.deepEqual(summary.filesProcessed[0].unmappedColumns, ["EXTRA_INTERNAL_COL"]);
    assert.equal(summary.channels.unknownChannels.fax_legacy, 1);
    assert.equal(summary.channels.malformedChannelSyntax.length, 2);
    assert.equal(summary.diagnostics.malformedListIds.length, 1);
    assert.equal(summary.diagnostics.doubleOptInInvalidValues.length, 1);
    assert.equal(summary.diagnostics.unsupportedFrequencyValues["Monthly x1"], 1);
    assert.equal(JSON.stringify(summary).includes("a@example.test"), false);
    assert.equal(JSON.stringify(summary).includes("b@example.test"), false);

    assert.throws(
        () => convertBrevoExportsToSnapshot({ list24Csv: "FIRSTNAME,LASTNAME\nA,B\n" }),
        (err: unknown) => err instanceof CsvConversionError && /Missing required column\(s\): EMAIL/.test(err.message)
    );

    assert.throws(
        () => convertBrevoExportsToSnapshot({ list24Csv: "EMAIL,MEMBERSHIP,MEMBERSHIP_ID\na@example.test,1,2\n" }),
        (err: unknown) => err instanceof CsvConversionError && /Ambiguous columns for "MEMBERSHIP_ID"/.test(err.message)
    );

    assert.throws(
        () => convertBrevoExportsToSnapshot({
            list24Csv: "EMAIL\na@example.test\n",
            listFixtures: Object.values(LISTMONK_MIGRATION_DESTINATIONS).filter(l => l.id !== 6),
        }),
        /List 6/
    );
});

test("parses Brevo pipe-delimited channel and _listIds arrays, preserves List 8 suppression, and distinguishes sms_marketing from email_marketing", () => {
    const list24Csv = [
        LIST_24_HEADERS,
        // Real pipe-delimited _SUBSCRIBED and _listIds
        list24Row({
            EMAIL: "multi.list@example.test",
            _SUBSCRIBED: "['email_marketing'|'sms_marketing']",
            _BLOCKLISTED: "",
            _listIds: "[7|21|24|29]",
        }),
        // Reversed channel order + List 8 suppression embedded inside _listIds
        list24Row({
            EMAIL: "list8.in.pipe@example.test",
            _SUBSCRIBED: "['sms_marketing'|'email_marketing']",
            _BLOCKLISTED: "",
            _listIds: "[21|8|29]",
        }),
        // Single-element sms_marketing blocklist must NOT trigger email suppression
        list24Row({
            EMAIL: "sms.marketing.blocked@example.test",
            _SUBSCRIBED: "['email_marketing']",
            _BLOCKLISTED: "['sms_marketing']",
            _listIds: "[24]",
        }),
        // Multi-element blocklist containing email_marketing MUST trigger email suppression
        list24Row({
            EMAIL: "email.and.sms.blocked@example.test",
            _SUBSCRIBED: "['sms_marketing']",
            _BLOCKLISTED: "['sms_marketing'|'email_marketing']",
            _listIds: "[24]",
        }),
        // Single-ID [8] and comma-delimited fallback still work
        list24Row({
            EMAIL: "comma.fallback@example.test",
            _SUBSCRIBED: "email_marketing,sms_marketing",
            _BLOCKLISTED: "",
            _listIds: "24,29",
        }),
    ].join("\n");

    const { snapshot, summary } = convertBrevoExportsToSnapshot({ list24Csv });

    assert.equal(summary.channels.malformedChannelSyntax.length, 0);
    assert.equal(summary.diagnostics.malformedListIds.length, 0);
    assert.deepEqual(summary.channels.unknownChannels, {}, "sms_marketing must be recognized as a known Brevo channel");

    const multiList = snapshot.brevoContacts.find(c => c.email === "multi.list@example.test")!;
    assert.deepEqual(multiList.listIds, [7, 21, 24, 29]);
    assert.deepEqual(multiList.attributes?.BREVO_LIST_IDS, [7, 21, 24, 29]);
    assert.deepEqual(multiList.attributes?.BREVO_SUBSCRIBED_CHANNELS, ["email_marketing", "sms_marketing"]);

    const list8Embedded = snapshot.brevoContacts.find(c => c.email === "list8.in.pipe@example.test")!;
    assert.deepEqual(list8Embedded.listIds, [8, 21, 24, 29]);
    assert.deepEqual(list8Embedded.attributes?.BREVO_LIST_IDS, [8, 21, 29]);

    const smsOnly = snapshot.brevoContacts.find(c => c.email === "sms.marketing.blocked@example.test")!;
    assert.equal(smsOnly.emailBlacklisted, undefined);
    assert.deepEqual(smsOnly.attributes?.BREVO_BLOCKLISTED_CHANNELS, ["sms_marketing"]);
    assert.equal(summary.channels.nonEmailBlocklistOnlyContacts, 1);

    const emailAndSmsBlocked = snapshot.brevoContacts.find(c => c.email === "email.and.sms.blocked@example.test")!;
    assert.equal(emailAndSmsBlocked.emailBlacklisted, true);
    assert.deepEqual(emailAndSmsBlocked.attributes?.BREVO_BLOCKLISTED_CHANNELS, ["email_marketing", "sms_marketing"]);

    const commaFallback = snapshot.brevoContacts.find(c => c.email === "comma.fallback@example.test")!;
    assert.deepEqual(commaFallback.listIds, [24, 29]);
    assert.deepEqual(commaFallback.attributes?.BREVO_SUBSCRIBED_CHANNELS, ["email_marketing", "sms_marketing"]);

    const plan = buildBrevoListmonkMigrationPlan(snapshot, summary.manifestSha256);
    assert.equal(plan.candidates.find(c => c.email === "list8.in.pipe@example.test")?.classification, "suppressed");
    assert.equal(plan.candidates.find(c => c.email === "email.and.sms.blocked@example.test")?.classification, "suppressed");
    assert.equal(plan.candidates.find(c => c.email === "sms.marketing.blocked@example.test")?.classification, "unclassified");

    // Genuinely malformed pipe-delimited inputs must fail closed into diagnostics
    const badPipeCsv = [
        LIST_24_HEADERS,
        list24Row({ EMAIL: "bad1@example.test", _SUBSCRIBED: "['email_marketing'|]", _listIds: "[7|bad|24]" }),
        list24Row({ EMAIL: "bad2@example.test", _SUBSCRIBED: "['true'|'sms_marketing']", _listIds: "[8]" }),
    ].join("\n");
    const badResult = convertBrevoExportsToSnapshot({ list24Csv: badPipeCsv });
    assert.equal(badResult.summary.channels.malformedChannelSyntax.length, 2);
    assert.equal(badResult.summary.diagnostics.malformedListIds.length, 1);
});
