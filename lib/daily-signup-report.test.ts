import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type SentMessage = {
    to?: unknown;
    tags?: string[];
    sender?: { name?: string };
    htmlContent?: unknown;
};

function loadReport(options: { failSend?: boolean } = {}) {
    const messages: SentMessage[] = [];
    let queryCount = 0;
    const source = readFileSync(path.join(process.cwd(), "lib/daily-signup-report.ts"), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "@/lib/db": {
            query: async () => {
                queryCount++;
                return queryCount === 1
                    ? { rows: [{ name: "Asha", designation: "Analyst", company: "Example", community: "Solar", fully_signed_up: true }] }
                    : { rows: [{ total: 42 }] };
            },
        },
        "@/lib/email": {
            sendEmail: async (message: SentMessage) => {
                messages.push(message);
                if (options.failSend) throw new Error("mock provider rejection");
            },
        },
    };
    const require = (specifier: string) => {
        if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
        return mocks[specifier];
    };
    vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, { process: { env: {} }, Intl, Date })(require, moduleObject, moduleObject.exports);
    return { send: moduleObject.exports.sendDailySignupReport as (recipients: string[], now: Date) => Promise<Record<string, unknown>>, messages };
}

test("daily signup report preserves internal recipients, central message data, and result totals", async () => {
    const report = loadReport();
    const result = await report.send(["one@example.test", "two@example.test"], new Date("2026-12-03T12:30:00.000Z"));
    assert.equal(report.messages.length, 2);
    assert.deepEqual(JSON.parse(JSON.stringify(report.messages.map(message => message.to))), ["one@example.test", "two@example.test"]);
    assert.equal(report.messages[0].tags?.[0], "daily-user-signup-report");
    assert.equal(report.messages[0].sender?.name, "ENERGDIVE Automation");
    assert.match(String(report.messages[0].htmlContent), /Asha/);
    assert.deepEqual(JSON.parse(JSON.stringify(result)), { totalUsers: 1, totalContactsToDate: 42, fullySignedUp: 1, partiallySignedUp: 0, reportDate: "3 December 2026" });
});

test("daily signup report stops after the first send failure", async () => {
    const report = loadReport({ failSend: true });
    await assert.rejects(report.send(["one@example.test", "two@example.test"], new Date("2026-12-03T12:30:00.000Z")), /mock provider rejection/);
    assert.equal(report.messages.length, 1);
});
