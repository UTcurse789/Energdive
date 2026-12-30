import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type SentMessage = Record<string, unknown>;

class MockEmailProviderError extends Error {
    constructor(
        public readonly provider: string,
        public readonly code: string,
        message: string,
        public readonly cause?: unknown,
        metadata: { httpStatus?: number; deliveryCertainty?: string } = {}
    ) {
        super(message);
        this.httpStatus = metadata.httpStatus;
        this.deliveryCertainty = metadata.deliveryCertainty;
    }
    readonly httpStatus?: number;
    readonly deliveryCertainty?: string;
}

function loadRoute(relativePath: string, options: { authenticated?: boolean; send?: (message: SentMessage) => Promise<unknown> } = {}) {
    const sent: SentMessage[] = [];
    const emailService = {
        getProviderName: () => "ses",
        send: async (message: SentMessage) => {
            sent.push(message);
            return options.send ? options.send(message) : { provider: "ses", messageId: "mock", raw: {} };
        },
    };
    const nextServer = { NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) } };
    const mocks: Record<string, unknown> = {
        "next/server": nextServer,
        "@clerk/nextjs/server": { auth: async () => ({ userId: options.authenticated === false ? null : "user_test" }) },
        "@/lib/scoped-email-otp": { issueEmailOtp: async () => "654321", OtpRateLimitError: class extends Error {} },
        "@/lib/email/index": { emailService, EmailProviderError: MockEmailProviderError },
    };
    const source = readFileSync(path.join(process.cwd(), relativePath), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    const errors: unknown[][] = [];
    const logs: unknown[][] = [];
    vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, {
        require: (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        },
        module,
        exports: moduleObject.exports,
        process: { env: { EMAIL_PROVIDER: "ses" } },
        Response,
        console: { error: (...args: unknown[]) => errors.push(args), log: (...args: unknown[]) => logs.push(args) },
    }, { filename: relativePath })(
        (specifier: string) => {
            if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
            return mocks[specifier];
        }, moduleObject, moduleObject.exports
    );
    return { post: moduleObject.exports.POST as (request: Request) => Promise<Response>, sent, errors, logs };
}

function request() {
    return new Request("http://localhost/api/auth/otp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: " Member@Example.test " }) });
}

for (const [name, file] of [
    ["onboarding", "app/api/auth/email-otp-send/route.ts"],
    ["magic", "app/api/auth/magic-email-otp-send/route.ts"],
] as const) {
    test(`${name} OTP uses the central transactional sender and preserves its success response`, async () => {
        const route = loadRoute(file);
        const response = await route.post(request());
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { success: true });
        assert.equal(route.sent.length, 1);
        assert.equal(JSON.stringify(route.sent[0].to), JSON.stringify([{ email: "member@example.test" }]));
        assert.ok(!String(route.sent[0].subject).includes("654321"), "OTP must not leak into SES/Sessy subject metadata");
        assert.ok(String(route.sent[0].htmlContent).includes("654321"), "OTP remains in the actual email body");
        assert.equal(route.sent[0].recipientNamePolicy, "omit-when-absent");
        assert.equal(route.sent[0].successResponseMode, "accept-any-success");
    });

    test(`${name} OTP does not log provider causes, response bodies, credentials, or OTPs`, async () => {
        const sensitiveCause = { responseBody: "provider-body", credential: "secret-key", otp: "654321" };
        const route = loadRoute(file, {
            send: async () => { throw new MockEmailProviderError("ses", "AccessDeniedException", "provider-body", sensitiveCause, { httpStatus: 403, deliveryCertainty: "not-accepted" }); },
        });
        const response = await route.post(request());
        assert.equal(response.status, 500);
        assert.deepEqual(await response.json(), { error: "Failed to send verification email" });
        const output = JSON.stringify({ errors: route.errors, logs: route.logs });
        assert.ok(!output.includes("provider-body") && !output.includes("secret-key") && !output.includes("654321"));
        const metadata = route.errors[0]?.[1] as { provider?: unknown; code?: unknown };
        assert.equal(metadata.provider, "ses");
        assert.equal(metadata.code, "AccessDeniedException");
    });
}

test("onboarding OTP retains its unauthorized response", async () => {
    const route = loadRoute("app/api/auth/email-otp-send/route.ts", { authenticated: false });
    const response = await route.post(request());
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: "Unauthorized" });
    assert.equal(route.sent.length, 0);
});
