import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import vm from "node:vm";

type Scenario = {
  failResourceEmail?: boolean;
};

function loadRoute(scenario: Scenario = {}) {
  const resourceEmails: Array<Record<string, unknown>> = [];
  const partnerNotifications: Array<Record<string, unknown>> = [];
  const logEvents: Array<unknown[]> = [];
  let attachmentFetches = 0;
  const source = readFileSync(
    path.join(process.cwd(), "app/api/resource-hub/download/route.ts"),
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
  const resource = {
    id: 101,
    slug: "grid-report",
    title: "Grid Report",
    shortTitle: "Grid Report",
    file_url: "https://files.example.test/grid-report.pdf",
    fileName: "grid-report.pdf",
    resource_type: "Report",
    showCode: "IEW",
    eventName: null,
    year: 2026,
    content_access: { access_type: "authenticated" },
  };
  const mocks: Record<string, unknown> = {
    "@clerk/nextjs/server": {
      auth: async () => ({ userId: "clerk-test-user" }),
      currentUser: async () => ({
        firstName: "Asha",
        lastName: "Member",
        primaryEmailAddress: { emailAddress: "member@example.test" },
        publicMetadata: { onboarding_completed: true },
      }),
    },
    "next/server": {
      NextResponse: class NextResponse extends Response {
        static json(body: unknown, init?: ResponseInit) {
          return Response.json(body, init);
        }
      },
    },
    "@/lib/resource-center": { getResourceCenterResource: async () => resource },
    "@/lib/queries": {
      addPaperDownload: async () => undefined,
      getUserProfile: async () => ({
        id: 17,
        email: "member@example.test",
        first_name: "Asha",
        onboarding_completed: true,
        phone: null,
        organization: null,
      }),
      hasDownloadedResource: async () => false,
    },
    "@/lib/purchases": { hasPurchased: async () => true },
    "@/lib/queries/saved-articles": { saveArticleForUser: async () => undefined },
    "@/lib/getFullUserProfile": {
      getFullUserProfile: async () => ({
        email: "member@example.test",
        first_name: "Asha",
        last_name: "Member",
        phone: null,
        organization: null,
        job_title: null,
      }),
    },
    "@/lib/zoho-leads": { createZohoLead: async () => ({ id: "mock-lead" }) },
    "@/lib/system-logger": {
      logEvent: async (...args: unknown[]) => {
        logEvents.push(args);
      },
    },
    "@/lib/resource-download-events": {
      recordResourceDownloadEvent: async () => 71,
    },
    "@/lib/resource-third-party-notifications": {
      sendThirdPartyResourceDownloadEmails: async (message: Record<string, unknown>) => {
        partnerNotifications.push(message);
        return [{ recipientEmail: "partner@example.test", status: "sent" }];
      },
    },
    "@/lib/email": {
      sendResourceReadyEmail: async (message: Record<string, unknown>) => {
        resourceEmails.push(message);
        if (scenario.failResourceEmail) throw new Error("mock resource send failure");
      },
    },
    "@/lib/pdf-watermark": { addIpWatermark: async (value: ArrayBuffer) => value },
  };
  const require = (specifier: string) => {
    if (!(specifier in mocks)) throw new Error(`Unexpected import: ${specifier}`);
    return mocks[specifier];
  };
  const fetch = async (input: string | URL) => {
    if (String(input).startsWith("https://files.example.test/")) {
      attachmentFetches++;
      return new Response(Buffer.from("mock pdf"), {
        status: 200,
        headers: { "content-length": "8", "content-type": "application/pdf" },
      });
    }
    return Response.json({ error: true });
  };
  vm.runInNewContext(`(function(require, module, exports) {${compiled}\n})`, {
    AbortSignal,
    Buffer,
    Date,
    URL,
    Response,
    console: { error() {}, warn() {}, log() {} },
    fetch,
    process: { env: { THIRD_PARTY_RESOURCE_SHOWS: "IEW" } },
  })(require, moduleObject, moduleObject.exports);

  return {
    POST: moduleObject.exports.POST as (request: Request) => Promise<Response>,
    resourceEmails,
    partnerNotifications,
    logEvents,
    attachmentFetches: () => attachmentFetches,
  };
}

function resourceRequest() {
  return new Request("http://local.test/api/resource-hub/download", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "127.0.0.1",
    },
    body: JSON.stringify({ slug: "grid-report" }),
  });
}

test("resource download keeps partner notification separate and routes the ready email through the central helper", async () => {
  const route = loadRoute();
  const response = await route.POST(resourceRequest());
  const body = await response.json();

  assert.equal(response.status, 200);
  assert.equal((body as { success: boolean }).success, true);
  assert.equal(route.partnerNotifications.length, 1);
  assert.equal(route.resourceEmails.length, 1);
  assert.equal(route.resourceEmails[0].to, "member@example.test");
  assert.equal(route.resourceEmails[0].resourceTitle, "Grid Report");
  assert.deepEqual(JSON.parse(JSON.stringify(route.resourceEmails[0].attachment)), {
    name: "grid-report.pdf",
    content: "bW9jayBwZGY=",
  });
  assert.equal(route.attachmentFetches(), 1);
});

test("a central resource-ready email failure does not reverse a recorded successful download", async () => {
  const route = loadRoute({ failResourceEmail: true });
  const response = await route.POST(resourceRequest());
  const body = (await response.json()) as {
    success: boolean;
    downloadEventId: number;
    resourceEmail: { status: string; error?: string };
  };

  assert.equal(response.status, 200);
  assert.equal(body.success, true);
  assert.equal(body.downloadEventId, 71);
  assert.equal(body.resourceEmail.status, "failed");
  assert.match(body.resourceEmail.error || "", /mock resource send failure/);
  assert.equal(route.resourceEmails.length, 1);
  assert.equal(route.logEvents.length > 0, true);
});
