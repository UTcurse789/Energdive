import "dotenv/config";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
    applyBrevoListmonkMigrationPlan,
    assertZeroEmailMigrationSafety,
    buildBrevoListmonkMigrationPlan,
    LISTMONK_MIGRATION_DESTINATIONS,
    sha256,
    type BrevoListmonkMigrationSnapshot,
} from "../lib/brevo-listmonk-migration";
import { getListmonkConfig, ListmonkClient } from "../lib/listmonk";

type Arguments = {
    input?: string;
    report?: string;
    resume?: string;
    mode?: "dry-run" | "apply";
    confirmed: boolean;
    manifestSha256?: string;
    batchSize: number;
};

function usage(): never {
    throw new Error(
        "Usage: tsx scripts/migrate-brevo-to-listmonk.ts --input <snapshot.json> --dry-run [--report <report.json>]\n" +
        "Apply requires: --apply --confirm-apply --manifest-sha256 <sha256> [--batch-size <n>] [--resume <report.json>]"
    );
}

function parseArguments(argv: string[]): Arguments {
    const args: Arguments = { confirmed: false, batchSize: 50 };
    for (let index = 0; index < argv.length; index += 1) {
        const value = argv[index];
        if (value === "--dry-run") args.mode = "dry-run";
        else if (value === "--apply") args.mode = "apply";
        else if (value === "--confirm-apply") args.confirmed = true;
        else if (value === "--input") args.input = argv[++index];
        else if (value === "--report") args.report = argv[++index];
        else if (value === "--resume") args.resume = argv[++index];
        else if (value === "--manifest-sha256") args.manifestSha256 = argv[++index];
        else if (value === "--batch-size") args.batchSize = Number(argv[++index]);
        else usage();
    }
    if (!args.input || !args.mode || !Number.isInteger(args.batchSize) || args.batchSize <= 0) usage();
    if (args.mode === "apply" && (!args.confirmed || !args.manifestSha256)) usage();
    return args;
}

function assertConfiguredDestinationIds() {
    const config = getListmonkConfig();
    const expected = LISTMONK_MIGRATION_DESTINATIONS;
    if (config.newsletterListId !== expected.newsletter.id
        || config.registeredListId !== expected.registered.id
        || config.partialListId !== expected.partial.id
        || config.unsubscribersListId !== expected.suppressed.id
        || config.holdingListId !== expected.holding.id) {
        throw new Error("Listmonk destination list configuration does not match the reviewed migration mapping");
    }
    return config;
}

type AppliedEntry = { fingerprint: string; result: string; classification?: string; detail?: string };

async function readResume(resumePath: string | undefined, manifestSha256: string): Promise<AppliedEntry[]> {
    if (!resumePath) return [];
    const prior = JSON.parse(await readFile(resolve(resumePath), "utf8")) as {
        manifestSha256?: string;
        applied?: AppliedEntry[];
    };
    if (prior.manifestSha256 !== manifestSha256) {
        throw new Error("Resume report manifest does not match this immutable input snapshot");
    }
    return prior.applied || [];
}

async function writeReport(path: string, report: unknown, overwrite = false) {
    const outputPath = resolve(path);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: overwrite ? "w" : "wx" });
}

async function main() {
    const args = parseArguments(process.argv.slice(2));
    const inputPath = resolve(args.input!);
    const rawInput = await readFile(inputPath);
    const manifestSha256 = sha256(rawInput);
    if (args.mode === "apply" && args.manifestSha256 !== manifestSha256) {
        throw new Error("--manifest-sha256 does not match the immutable input snapshot");
    }
    const snapshot = JSON.parse(rawInput.toString("utf8")) as BrevoListmonkMigrationSnapshot;
    const plan = buildBrevoListmonkMigrationPlan(snapshot, manifestSha256);
    const reportPath = args.report || `${inputPath}.${args.mode}.report.json`;

    if (args.mode === "dry-run") {
        await writeReport(reportPath, { mode: "dry-run", ...plan.report });
        console.log(`[BREVO_LISTMONK_MIGRATION] Dry-run report created. Candidates: ${plan.report.uniqueCandidates}; manifest: ${manifestSha256}`);
        return;
    }

    // No provider client is created in dry-run mode. Apply is intentionally
    // explicit, manifest-bound, and only mutates Listmonk contacts.
    const config = assertConfiguredDestinationIds();
    const priorApplied = await readResume(args.resume, manifestSha256);
    const completed = new Set(priorApplied
        .filter(entry => ["created", "updated", "blocklisted", "skipped_unowned", "skipped_blocklisted"].includes(entry.result))
        .map(entry => entry.fingerprint));
    const pending = plan.candidates.filter(candidate => !completed.has(candidate.fingerprint));
    const client = new ListmonkClient(config);
    await assertZeroEmailMigrationSafety(client);
    const applied = [...priorApplied];
    // Write a redacted checkpoint before the first provider mutation so a
    // batch can be resumed with the exact immutable source manifest.
    await writeReport(reportPath, { mode: "apply", ...plan.report, applied }, Boolean(args.resume && resolve(args.resume) === resolve(reportPath)));
    for (let offset = 0; offset < pending.length; offset += args.batchSize) {
        const batch = pending.slice(offset, offset + args.batchSize);
        applied.push(...await applyBrevoListmonkMigrationPlan(batch, client));
        await writeReport(reportPath, { mode: "apply", ...plan.report, applied }, true);
    }
    console.log(`[BREVO_LISTMONK_MIGRATION] Apply report created. Processed: ${pending.length}; manifest: ${manifestSha256}`);
}

main().catch((error: unknown) => {
    // Deliberately do not serialize raw input, provider responses, or credentials.
    console.error("[BREVO_LISTMONK_MIGRATION] Aborted:", error instanceof Error ? error.message : "unknown_error");
    process.exitCode = 1;
});
