import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

function loadModule(options: { failSend?: boolean } = {}) {
    const dbCalls: Array<{ sql: string; params: unknown[] }> = [];
    const sentMessages: Array<Record<string, unknown>> = [];

    const source = readFileSync(
        path.join(process.cwd(), "lib/resource-third-party-notifications.ts"),
        "utf8"
    );
    const compiled = ts.transpileModule(source, {
        compilerOptions: {
            target: ts.ScriptTarget.ES2020,
            module: ts.ModuleKind.CommonJS,
            esModuleInterop: true,
        },
    }).outputText;

    const moduleObject = { exports: {} as Record<string, unknown> };
    const mocks: Record<string, unknown> = {
        "@/lib/db": {
            query: async (sql: string, params: unknown[] = []) => {
                dbCalls.push({ sql, params });
                return { rows: [] };
            },
        },
        "@/lib/email/index": {
            emailService: {
                send: async (message: Record<string, unknown>) => {
                    sentMessages.push(message);
                    if (options.failSend) {
                        throw new Error("SES third-party delivery failed");
                    }
                    return { provider: "ses", messageId: "ses-tp-1", raw: {} };
                },
            },
        },
    };

    const require = (specifier: string) => {
        if (!(specifier in mocks)) {
            throw new Error(`Unexpected import: ${specifier}`);
        }
        return mocks[specifier];
    };

    vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, {
        console: { error() {}, warn() {}, log() {} },
        process: {
            env: {
                THIRD_PARTY_RESOURCE_NOTIFY_EMAILS: "IEW:partner@example.test",
                SES_FROM_EMAIL: "notifications@info.energdive.com",
                SES_FROM_NAME: "ENERGDIVE Notifications",
            },
        },
        Date,
        Intl,
        JSON,
    })(require, moduleObject, moduleObject.exports);

    return {
        sendThirdPartyResourceDownloadEmails: moduleObject.exports
            .sendThirdPartyResourceDownloadEmails as (input: Record<string, unknown>) => Promise<
            Array<{ recipientEmail: string | null; status: string; messageId?: string | null; error?: string }>
        >,
        dbCalls,
        sentMessages,
    };
}

test("sends third-party resource download notifications through AWS SES and logs DB audit row", async () => {
    const mod = loadModule();
    const results = await mod.sendThirdPartyResourceDownloadEmails({
        downloadEventId: 91,
        resource: {
            slug: "solar-outlook-2026",
            title: "Solar & Grid <Outlook> 2026",
            resource_type: "Report",
            showCode: "IEW",
            eventName: "India Energy Week",
            year: 2026,
            fileName: "solar-outlook-2026.pdf",
        },
        user: {
            email: "visitor@example.test",
            firstName: "Asha",
            lastName: "Verma",
            company: "GridCo & Partners",
        },
        downloadedAt: new Date("2026-06-01T10:00:00.000Z"),
        downloadSource: "resource-hub",
        landingPageUrl: "https://www.energdive.com/resource-hub/solar-outlook-2026",
    });

    assert.deepEqual(JSON.parse(JSON.stringify(results)), [
        { recipientEmail: "partner@example.test", status: "sent", messageId: "ses-tp-1" },
    ]);
    assert.equal(mod.sentMessages.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(mod.sentMessages[0].sender)), {
        email: "notifications@info.energdive.com",
        name: "ENERGDIVE Notifications",
    });
    assert.deepEqual(JSON.parse(JSON.stringify(mod.sentMessages[0].to)), [
        { email: "partner@example.test" },
    ]);
    assert.equal(
        mod.sentMessages[0].subject,
        "[ENERGDIVE] Resource Download: Solar & Grid <Outlook> 2026"
    );
    assert.match(String(mod.sentMessages[0].htmlContent), /Solar &amp; Grid &lt;Outlook&gt; 2026/);
    assert.match(String(mod.sentMessages[0].htmlContent), /GridCo &amp; Partners/);
    assert.match(String(mod.sentMessages[0].textContent), /Downloader Email: visitor@example\.test/);
    assert.deepEqual(JSON.parse(JSON.stringify(mod.sentMessages[0].tags)), [
        "resource-download",
        "third-party-resource",
    ]);
    assert.equal(mod.dbCalls.length, 1);
    assert.equal(mod.dbCalls[0].params[7], "sent");
    assert.equal(mod.dbCalls[0].params[8], "ses-tp-1");
});

test("records failed status in DB when SES delivery throws for a third-party notification", async () => {
    const mod = loadModule({ failSend: true });
    const results = await mod.sendThirdPartyResourceDownloadEmails({
        downloadEventId: 92,
        resource: {
            slug: "solar-outlook-2026",
            title: "Solar Outlook 2026",
            showCode: "IEW",
        },
        user: {
            email: "visitor@example.test",
        },
    });

    assert.equal(results.length, 1);
    assert.equal(results[0].status, "failed");
    assert.match(results[0].error || "", /SES third-party delivery failed/);
    assert.equal(mod.dbCalls.length, 1);
    assert.equal(mod.dbCalls[0].params[7], "failed");
    assert.match(String(mod.dbCalls[0].params[9]), /SES third-party delivery failed/);
});
