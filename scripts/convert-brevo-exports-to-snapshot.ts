import { constants } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
    convertBrevoExportsToSnapshot,
    type BrevoExportConverterInputs,
} from "../lib/brevo-export-converter";
import type { MigrationListFixture } from "../lib/brevo-listmonk-migration";

type Arguments = {
    inputDir?: string;
    list7?: string;
    list8?: string;
    list21?: string;
    list24?: string;
    suppressions?: string;
    canonicalProfiles?: string;
    canonicalConsent?: string;
    localSuppressions?: string;
    listFixtures?: string;
    out?: string;
    summary?: string;
    overwrite: boolean;
    allowMalformed: boolean;
};

function usage(): never {
    throw new Error(
        "Usage: tsx scripts/convert-brevo-exports-to-snapshot.ts --out <snapshot.json> " +
        "[--input-dir <dir>] [--list-7 <file>] [--list-8 <file>] [--list-21 <file>] [--list-24 <file>] " +
        "[--suppressions <file>] [--canonical-profiles <file>] [--canonical-consent <file>] " +
        "[--local-suppressions <file>] [--list-fixtures <fixtures.json>] [--summary <summary.json>] " +
        "[--overwrite] [--allow-malformed]"
    );
}

function parseArguments(argv: string[]): Arguments {
    const args: Arguments = { overwrite: false, allowMalformed: false };
    for (let index = 0; index < argv.length; index += 1) {
        const flag = argv[index];
        if (flag === "--input-dir") args.inputDir = argv[++index];
        else if (flag === "--list-7") args.list7 = argv[++index];
        else if (flag === "--list-8") args.list8 = argv[++index];
        else if (flag === "--list-21") args.list21 = argv[++index];
        else if (flag === "--list-24") args.list24 = argv[++index];
        else if (flag === "--suppressions") args.suppressions = argv[++index];
        else if (flag === "--canonical-profiles") args.canonicalProfiles = argv[++index];
        else if (flag === "--canonical-consent") args.canonicalConsent = argv[++index];
        else if (flag === "--local-suppressions") args.localSuppressions = argv[++index];
        else if (flag === "--list-fixtures") args.listFixtures = argv[++index];
        else if (flag === "--out") args.out = argv[++index];
        else if (flag === "--summary") args.summary = argv[++index];
        else if (flag === "--overwrite") args.overwrite = true;
        else if (flag === "--allow-malformed") args.allowMalformed = true;
        else usage();
    }
    if (!args.out) usage();
    return args;
}

async function fileExists(path: string): Promise<boolean> {
    try {
        await access(path, constants.R_OK);
        return true;
    } catch {
        return false;
    }
}

async function readOptionalCsv(
    explicitPath: string | undefined,
    inputDir: string | undefined,
    defaultFileName: string
): Promise<string | undefined> {
    if (explicitPath) {
        return readFile(resolve(explicitPath), "utf8");
    }
    if (!inputDir) return undefined;
    const candidate = resolve(join(inputDir, defaultFileName));
    if (await fileExists(candidate)) {
        return readFile(candidate, "utf8");
    }
    return undefined;
}

async function writeJsonFile(path: string, data: unknown, overwrite: boolean): Promise<string> {
    const outputPath = resolve(path);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        flag: overwrite ? "w" : "wx",
    });
    return outputPath;
}

async function main() {
    const args = parseArguments(process.argv.slice(2));
    const [
        list7Csv,
        list8Csv,
        list21Csv,
        list24Csv,
        suppressionsCsv,
        canonicalProfilesCsv,
        canonicalConsentCsv,
        localSuppressionsCsv,
    ] = await Promise.all([
        readOptionalCsv(args.list7, args.inputDir, "brevo-list-7.csv"),
        readOptionalCsv(args.list8, args.inputDir, "brevo-list-8.csv"),
        readOptionalCsv(args.list21, args.inputDir, "brevo-list-21.csv"),
        readOptionalCsv(args.list24, args.inputDir, "brevo-list-24.csv"),
        readOptionalCsv(args.suppressions, args.inputDir, "brevo-suppressions.csv"),
        readOptionalCsv(args.canonicalProfiles, args.inputDir, "canonical-profiles.csv"),
        readOptionalCsv(args.canonicalConsent, args.inputDir, "canonical-consent.csv"),
        readOptionalCsv(args.localSuppressions, args.inputDir, "local-suppressions.csv"),
    ]);

    if (
        list7Csv === undefined
        && list8Csv === undefined
        && list21Csv === undefined
        && list24Csv === undefined
        && suppressionsCsv === undefined
        && canonicalProfilesCsv === undefined
        && canonicalConsentCsv === undefined
        && localSuppressionsCsv === undefined
    ) {
        throw new Error("No input CSV files were found or specified");
    }

    let listFixtures: MigrationListFixture[] | undefined;
    if (args.listFixtures) {
        listFixtures = JSON.parse(await readFile(resolve(args.listFixtures), "utf8")) as MigrationListFixture[];
    }

    const converterInputs: BrevoExportConverterInputs = {
        list7Csv,
        list8Csv,
        list21Csv,
        list24Csv,
        suppressionsCsv,
        canonicalProfilesCsv,
        canonicalConsentCsv,
        localSuppressionsCsv,
        listFixtures,
    };

    const { snapshot, summary } = convertBrevoExportsToSnapshot(converterInputs);
    const summaryPath = args.summary || `${args.out}.summary.json`;
    await writeJsonFile(summaryPath, summary, args.overwrite);

    const malformedCount = summary.channels.malformedChannelSyntax.length + summary.diagnostics.malformedListIds.length;
    if (malformedCount > 0 && !args.allowMalformed) {
        throw new Error(
            `Aborted before writing snapshot: detected ${summary.channels.malformedChannelSyntax.length} malformed channel cell(s) ` +
            `and ${summary.diagnostics.malformedListIds.length} malformed _listIds cell(s). Inspect redacted summary at ${resolve(summaryPath)}`
        );
    }

    await writeJsonFile(args.out!, snapshot, args.overwrite);
    console.log(
        `[BREVO_EXPORT_CONVERTER] Snapshot created. Brevo contacts: ${summary.counts.brevoUniqueContacts}; ` +
        `suppressed: ${summary.suppressions.totalUniqueSuppressedCandidates}; manifest: ${summary.manifestSha256}`
    );
}

main().catch((error: unknown) => {
    console.error("[BREVO_EXPORT_CONVERTER] Aborted:", error instanceof Error ? error.message : "unknown_error");
    process.exitCode = 1;
});
