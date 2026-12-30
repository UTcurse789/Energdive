import { reportListmonkReconciliationIssue } from "./listmonk-reconciliation";

/**
 * Server-side Listmonk subscriber synchronization.
 * Energdive remains the source of truth; this module never writes to its DB.
 */
const DEFAULT_TIMEOUT_MS = 5_000;

export type ListmonkSubscriberKind = "registered" | "newsletter_only" | "partial" | "unclassified";

export interface ListmonkListSummary {
    id: number;
    name: string;
    type?: string;
    optin?: string;
}

export interface ListmonkCampaignSummary {
    id: number;
    name: string;
    subject?: string;
    status: string;
    type?: string;
    lists: number[];
    sendAt?: string | null;
}

export interface ListmonkTemplateSummary {
    id: number;
    name: string;
    type: string;
    subject?: string;
    isDefault?: boolean;
}

export interface ListmonkListMembership {
    id: number;
    subscriptionStatus?: string;
}

export interface ListmonkSettingsSummary {
    sendOptinConfirmation: boolean;
    smtpEnabledCount: number;
    enabledMessengersCount: number;
}

export interface ListmonkSubscriber {
    id: number;
    email: string;
    name?: string;
    status?: string;
    lists?: number[];
    listMemberships?: ListmonkListMembership[];
    attribs?: Record<string, unknown>;
}

export interface ListmonkSubscriberAttributes {
    [key: string]: unknown;
    subscriber_kind: ListmonkSubscriberKind;
    sync_owner: "energdive";
    registration_completed: boolean;
    verification_status: string;
    preferred_frequency?: string;
    preferred_formats?: string[];
    industries?: string[];
    sub_industries?: string[];
    communities?: string[];
    sub_communities?: string[];
    membership_id?: string;
    source: string;
}

export interface ListmonkConfig {
    baseUrl: string;
    username: string;
    token: string;
    registeredListId: number;
    newsletterListId: number;
    partialListId: number;
    unsubscribersListId: number;
    holdingListId?: number;
    txTemplateId?: number;
    campaignTemplateId?: number;
    timeoutMs: number;
}

export type ListmonkEndpointCategory =
    | "subscriber_lookup"
    | "subscriber_create"
    | "subscriber_update"
    | "subscriber_blocklist"
    | "subscriber_list_membership"
    | "campaign_create"
    | "campaign_status"
    | "campaign_test"
    | "template_lookup"
    | "template_create"
    | "transactional_send"
    | "unknown";

export class ListmonkConfigurationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ListmonkConfigurationError";
    }
}

export class ListmonkApiError extends Error {
    constructor(
        message: string,
        public readonly httpStatus?: number,
        context: { method?: string; endpointCategory?: ListmonkEndpointCategory } = {}
    ) {
        super(message);
        this.name = "ListmonkApiError";
        this.method = context.method;
        this.endpointCategory = context.endpointCategory;
    }
    readonly method?: string;
    readonly endpointCategory?: ListmonkEndpointCategory;
}

export function normalizeListmonkEmail(email: string): string {
    return email.trim().toLowerCase();
}

export function buildListmonkEmailQuery(email: string): string {
    // Listmonk's `query` parameter is a SQL expression. Doubling a single
    // quote is the PostgreSQL string-literal escape convention used by it.
    const escapedEmail = normalizeListmonkEmail(email).replace(/'/g, "''");
    return `subscribers.email = '${escapedEmail}'`;
}

/** Only the active website newsletter cadences are supported by Listmonk. */
export function normalizeListmonkFrequency(value: unknown): "daily" | "weekly" | undefined {
    if (typeof value !== "string") return undefined;
    const normalized = value.trim().toLowerCase();
    if (normalized === "daily" || normalized === "daily x1") return "daily";
    if (normalized === "weekly" || normalized === "weekly x1") return "weekly";
    return undefined;
}

function parsePositiveInteger(value: string | undefined, variable: string): number {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new ListmonkConfigurationError(`${variable} must be a positive integer`);
    }
    return parsed;
}

export function getListmonkConfig(env: Record<string, string | undefined> = process.env): ListmonkConfig {
    const baseUrl = env.LISTMONK_BASE_URL?.trim();
    const username = env.LISTMONK_API_USERNAME?.trim();
    const token = env.LISTMONK_API_TOKEN;
    if (!baseUrl || !username || !token || /^your[-_ ]|placeholder|changeme/i.test(username) || /^your[-_ ]|placeholder|changeme/i.test(token)) {
        throw new ListmonkConfigurationError("Listmonk is not configured. LISTMONK_BASE_URL, LISTMONK_API_USERNAME, and LISTMONK_API_TOKEN are required.");
    }
    let normalizedBaseUrl: string;
    try {
        const parsed = new URL(baseUrl);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("unsupported protocol");
        if (parsed.hostname.toLowerCase() === "your-listmonk-domain.com") throw new Error("placeholder URL");
        normalizedBaseUrl = parsed.toString().replace(/\/$/, "");
    } catch {
        throw new ListmonkConfigurationError("LISTMONK_BASE_URL must be a valid HTTP(S) URL");
    }
    const txTemplateRaw = env.LISTMONK_TX_TEMPLATE_ID?.trim();
    const campaignTemplateRaw = env.LISTMONK_CAMPAIGN_TEMPLATE_ID?.trim();
    return {
        baseUrl: normalizedBaseUrl,
        username,
        token,
        registeredListId: parsePositiveInteger(env.LISTMONK_REGISTERED_LIST_ID || "4", "LISTMONK_REGISTERED_LIST_ID"),
        newsletterListId: parsePositiveInteger(env.LISTMONK_NEWSLETTER_LIST_ID || "3", "LISTMONK_NEWSLETTER_LIST_ID"),
        // List 6 is an administrative registration-status list. It is never
        // read by newsletter or briefing recipient discovery.
        partialListId: parsePositiveInteger(env.LISTMONK_PARTIAL_LIST_ID || "6", "LISTMONK_PARTIAL_LIST_ID"),
        unsubscribersListId: parsePositiveInteger(env.LISTMONK_UNSUBSCRIBERS_LIST_ID || "5", "LISTMONK_UNSUBSCRIBERS_LIST_ID"),
        holdingListId: parsePositiveInteger(env.LISTMONK_HOLDING_LIST_ID || "7", "LISTMONK_HOLDING_LIST_ID"),
        ...(txTemplateRaw ? { txTemplateId: parsePositiveInteger(txTemplateRaw, "LISTMONK_TX_TEMPLATE_ID") } : {}),
        ...(campaignTemplateRaw ? { campaignTemplateId: parsePositiveInteger(campaignTemplateRaw, "LISTMONK_CAMPAIGN_TEMPLATE_ID") } : {}),
        timeoutMs: DEFAULT_TIMEOUT_MS,
    };
}

function listmonkIsDisabled(env: Record<string, string | undefined> = process.env): boolean {
    return !env.LISTMONK_BASE_URL && !env.LISTMONK_API_USERNAME && !env.LISTMONK_API_TOKEN;
}

export function isBlocklistedListmonkSubscriber(subscriber: ListmonkSubscriber): boolean {
    const status = subscriber.status?.trim().toLowerCase();
    return status === "blocklisted" || status === "blocked" || status === "blocklist";
}

function isBlocklisted(subscriber: ListmonkSubscriber): boolean {
    return isBlocklistedListmonkSubscriber(subscriber);
}

export function isListmonkSubscriberSuppressed(
    subscriber: ListmonkSubscriber,
    config: Pick<ListmonkConfig, "unsubscribersListId">
): boolean {
    if (isBlocklisted(subscriber)) return true;
    if (subscriber.lists?.includes(config.unsubscribersListId)) return true;
    const attribs = subscriber.attribs || {};
    return Boolean(attribs.unsub_date || attribs.UNSUB_DATE || attribs.blocklisted);
}

export function isSubscriberOnList(subscriber: ListmonkSubscriber, listId: number): boolean {
    if (Array.isArray(subscriber.listMemberships) && subscriber.listMemberships.length > 0) {
        return subscriber.listMemberships.some(
            (entry) => entry.id === listId && entry.subscriptionStatus?.trim().toLowerCase() !== "unsubscribed"
        );
    }
    return Boolean(subscriber.lists?.includes(listId));
}

function isEnergdiveOwned(subscriber: ListmonkSubscriber): boolean {
    return subscriber.attribs?.sync_owner === "energdive";
}

function asRecord(value: unknown): Record<string, unknown> {
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function listIds(value: unknown): number[] {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.flatMap((entry) => {
        if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) return [entry];
        const id = asRecord(entry).id;
        return typeof id === "number" && Number.isInteger(id) && id > 0 ? [id] : [];
    }))];
}

function listMemberships(value: unknown): ListmonkListMembership[] {
    if (!Array.isArray(value)) return [];
    const result: ListmonkListMembership[] = [];
    for (const entry of value) {
        if (typeof entry === "number" && Number.isInteger(entry) && entry > 0) {
            result.push({ id: entry });
            continue;
        }
        const record = asRecord(entry);
        if (typeof record.id === "number" && Number.isInteger(record.id) && record.id > 0) {
            result.push({
                id: record.id,
                ...(typeof record.subscription_status === "string"
                    ? { subscriptionStatus: record.subscription_status }
                    : {}),
            });
        }
    }
    return result;
}

function normalizeSubscriber(value: unknown): ListmonkSubscriber | null {
    const raw = asRecord(value);
    if (typeof raw.id !== "number" || typeof raw.email !== "string") return null;
    const memberships = listMemberships(raw.lists);
    return {
        id: raw.id,
        email: raw.email,
        ...(typeof raw.name === "string" ? { name: raw.name } : {}),
        ...(typeof raw.status === "string" ? { status: raw.status } : {}),
        lists: listIds(raw.lists),
        ...(memberships.length > 0 ? { listMemberships: memberships } : {}),
        attribs: asRecord(raw.attribs),
    };
}

function readSubscriberList(payload: unknown): ListmonkSubscriber[] {
    const root = asRecord(payload);
    const data = root.data;
    const candidates = Array.isArray(data)
        ? data
        : Array.isArray(asRecord(data).results)
            ? asRecord(data).results as unknown[]
            : Array.isArray(root.results)
                ? root.results as unknown[]
                : [];
    return candidates.flatMap((candidate) => {
        const subscriber = normalizeSubscriber(candidate);
        return subscriber ? [subscriber] : [];
    });
}

function readSubscriber(payload: unknown): ListmonkSubscriber {
    const root = asRecord(payload);
    const data = asRecord(root.data);
    const candidate = normalizeSubscriber(typeof data.id === "number" ? data : root);
    if (!candidate) {
        throw new ListmonkApiError("Listmonk returned an invalid subscriber response");
    }
    return candidate;
}

function requestContext(path: string, method: string): { method: string; endpointCategory: ListmonkEndpointCategory } {
    if (/^\/api\/subscribers\/\d+\/blocklist$/.test(path)) return { method, endpointCategory: "subscriber_blocklist" };
    if (path === "/api/subscribers/lists") return { method, endpointCategory: "subscriber_list_membership" };
    if (/^\/api\/subscribers\/\d+$/.test(path)) return { method, endpointCategory: "subscriber_update" };
    if (path.startsWith("/api/subscribers")) {
        return { method, endpointCategory: method === "POST" ? "subscriber_create" : "subscriber_lookup" };
    }
    if (/^\/api\/campaigns\/\d+\/status$/.test(path)) return { method, endpointCategory: "campaign_status" };
    if (/^\/api\/campaigns\/\d+\/test$/.test(path)) return { method, endpointCategory: "campaign_test" };
    if (path === "/api/campaigns" && method === "POST") return { method, endpointCategory: "campaign_create" };
    if (path.startsWith("/api/templates")) {
        return { method, endpointCategory: method === "POST" ? "template_create" : "template_lookup" };
    }
    if (path === "/api/tx") return { method, endpointCategory: "transactional_send" };
    return { method, endpointCategory: "unknown" };
}

function requiredSubscriberName(name: string | undefined, fallbackEmail: string): string {
    return name?.trim() || fallbackEmail;
}

export interface ListmonkFetch {
    (input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface ListmonkCampaignInput {
    name: string;
    subject: string;
    lists: number[];
    body: string;
    altbody?: string;
    contentType?: "html" | "richtext" | "markdown" | "plain" | "visual";
    type?: "regular" | "optin";
    fromEmail?: string;
    templateId?: number;
    tags?: string[];
    sendAt?: string;
    messenger?: string;
    headers?: Array<Record<string, string>>;
}

export interface ListmonkTxAttachment {
    name: string;
    content: string;
    contentType?: string;
}

export interface ListmonkTransactionalInput {
    subscriberEmail?: string;
    subscriberEmails?: string[];
    subscriberMode?: "default" | "fallback" | "external";
    templateId?: number;
    subject?: string;
    fromEmail?: string;
    contentType?: "html" | "markdown" | "plain";
    data?: Record<string, unknown>;
    headers?: Array<Record<string, string>>;
    attachments?: ListmonkTxAttachment[];
}

// v3 omits the campaign-only content invocation, which is undefined for /api/tx.
const PASSTHROUGH_TX_TEMPLATE_NAME = "energdive-marketing-html-v3";
const cachedTxTemplateIds = new Map<string, number>();

export class ListmonkClient {
    constructor(private readonly config: ListmonkConfig, private readonly fetcher: ListmonkFetch = fetch) {}

    private async request(path: string, init: RequestInit = {}): Promise<unknown> {
        const context = requestContext(path, init.method || "GET");
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs);
        const authorization = Buffer.from(`${this.config.username}:${this.config.token}`).toString("base64");
        const isFormData = typeof FormData !== "undefined" && init.body instanceof FormData;
        const headers: Record<string, string> = {
            Authorization: `Basic ${authorization}`,
            ...(isFormData ? {} : { "Content-Type": "application/json" }),
        };
        try {
            let response: Response;
            try {
                response = await this.fetcher(`${this.config.baseUrl}${path}`, {
                    ...init,
                    signal: controller.signal,
                    headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
                });
            } catch {
                if (controller.signal.aborted) throw new ListmonkApiError("Listmonk request timed out", undefined, context);
                throw new ListmonkApiError("Listmonk request failed", undefined, context);
            }
            if (!response.ok) throw new ListmonkApiError(`Listmonk API request failed (HTTP ${response.status})`, response.status, context);
            if (response.status === 204) return {};
            try { return await response.json(); } catch { return {}; }
        } finally {
            clearTimeout(timeout);
        }
    }

    async getLists(): Promise<ListmonkListSummary[]> {
        const all: ListmonkListSummary[] = [];
        for (let page = 1; ; page += 1) {
            const payload = await this.request(`/api/lists?page=${page}&per_page=100`);
            const root = asRecord(payload);
            const data = root.data;
            const results = Array.isArray(data)
                ? data
                : Array.isArray(asRecord(data).results)
                    ? asRecord(data).results as unknown[]
                    : [];
            for (const item of results) {
                const raw = asRecord(item);
                if (typeof raw.id === "number" && typeof raw.name === "string") {
                    all.push({
                        id: raw.id,
                        name: raw.name,
                        ...(typeof raw.type === "string" ? { type: raw.type } : {}),
                        ...(typeof raw.optin === "string" ? { optin: raw.optin } : {}),
                    });
                }
            }
            const total = typeof asRecord(data).total === "number" ? asRecord(data).total as number : null;
            if (results.length === 0 || (total !== null && all.length >= total) || (total === null && results.length < 100)) {
                break;
            }
        }
        return all;
    }

    async getCampaigns(): Promise<ListmonkCampaignSummary[]> {
        const all: ListmonkCampaignSummary[] = [];
        for (let page = 1; ; page += 1) {
            const payload = await this.request(`/api/campaigns?page=${page}&per_page=100`);
            const root = asRecord(payload);
            const data = root.data;
            const results = Array.isArray(data)
                ? data
                : Array.isArray(asRecord(data).results)
                    ? asRecord(data).results as unknown[]
                    : [];
            for (const item of results) {
                const raw = asRecord(item);
                if (typeof raw.id === "number" && typeof raw.status === "string") {
                    all.push({
                        id: raw.id,
                        name: typeof raw.name === "string" ? raw.name : `campaign_${raw.id}`,
                        status: raw.status,
                        ...(typeof raw.type === "string" ? { type: raw.type } : {}),
                        lists: listIds(raw.lists),
                    });
                }
            }
            const total = typeof asRecord(data).total === "number" ? asRecord(data).total as number : null;
            if (results.length === 0 || (total !== null && all.length >= total) || (total === null && results.length < 100)) {
                break;
            }
        }
        return all;
    }

    async getSettings(): Promise<ListmonkSettingsSummary> {
        const payload = await this.request("/api/settings");
        const data = asRecord(asRecord(payload).data);
        const smtpEntries = Array.isArray(data.smtp) ? data.smtp : [];
        const messengers = Array.isArray(data.messengers) ? data.messengers : [];
        return {
            sendOptinConfirmation: data["app.send_optin_confirmation"] === true,
            smtpEnabledCount: smtpEntries.filter(entry => asRecord(entry).enabled === true).length,
            enabledMessengersCount: messengers.filter(entry => asRecord(entry).enabled === true).length,
        };
    }

    async getSubscribers(options: {
        listIds?: number[];
        query?: string;
        subscriptionStatus?: string;
        page?: number;
        perPage?: number;
    } = {}): Promise<{ results: ListmonkSubscriber[]; total: number | null }> {
        const params = new URLSearchParams();
        params.set("page", String(options.page || 1));
        params.set("per_page", String(options.perPage || 100));
        if (options.query) params.set("query", options.query);
        if (options.subscriptionStatus) params.set("subscription_status", options.subscriptionStatus);
        for (const listId of options.listIds || []) {
            params.append("list_id", String(listId));
        }
        const payload = await this.request(`/api/subscribers?${params.toString()}`, { cache: "no-store" });
        const root = asRecord(payload);
        const data = asRecord(root.data);
        const total = typeof data.total === "number" ? data.total : null;
        return { results: readSubscriberList(payload), total };
    }

    async getAllSubscribers(options: {
        listIds?: number[];
        query?: string;
        subscriptionStatus?: string;
        perPage?: number;
    } = {}): Promise<ListmonkSubscriber[]> {
        const perPage = options.perPage || 100;
        const all: ListmonkSubscriber[] = [];
        for (let page = 1; ; page += 1) {
            const { results, total } = await this.getSubscribers({ ...options, page, perPage });
            all.push(...results);
            if (results.length === 0 || (total !== null && all.length >= total) || (total === null && results.length < perPage)) {
                break;
            }
        }
        return all;
    }

    private assertCampaignListsAllowed(lists: number[]): void {
        if (!Array.isArray(lists) || lists.length === 0 || !lists.every((id) => Number.isInteger(id) && id > 0)) {
            throw new ListmonkApiError("Listmonk campaign requires at least one valid target list ID", 400, {
                method: "POST",
                endpointCategory: "campaign_create",
            });
        }
        const blockedLists = new Set(
            [
                this.config.unsubscribersListId,
                this.config.partialListId,
                this.config.holdingListId ?? 7,
            ].filter((id): id is number => typeof id === "number" && id > 0)
        );
        const disallowed = lists.filter((id) => blockedLists.has(id));
        if (disallowed.length > 0) {
            throw new ListmonkApiError(
                `Refusing to target restricted Listmonk list(s): ${disallowed.join(", ")}`,
                400,
                { method: "POST", endpointCategory: "campaign_create" }
            );
        }
    }

    async createCampaign(input: ListmonkCampaignInput): Promise<ListmonkCampaignSummary> {
        this.assertCampaignListsAllowed(input.lists);
        const body: Record<string, unknown> = {
            name: input.name,
            subject: input.subject,
            lists: [...new Set(input.lists)],
            type: input.type || "regular",
            content_type: input.contentType || "html",
            body: input.body,
            messenger: input.messenger || "email",
            ...(input.altbody ? { altbody: input.altbody } : {}),
            ...(input.fromEmail ? { from_email: input.fromEmail } : {}),
            ...(input.templateId || this.config.campaignTemplateId
                ? { template_id: input.templateId || this.config.campaignTemplateId }
                : {}),
            ...(input.tags?.length ? { tags: input.tags } : {}),
            ...(input.sendAt ? { send_at: input.sendAt } : {}),
            ...(input.headers?.length ? { headers: input.headers } : {}),
        };
        const payload = await this.request("/api/campaigns", {
            method: "POST",
            body: JSON.stringify(body),
        });
        const data = asRecord(asRecord(payload).data);
        const candidate = typeof data.id === "number" ? data : asRecord(payload);
        if (typeof candidate.id !== "number") {
            throw new ListmonkApiError("Listmonk returned an invalid campaign response", undefined, {
                method: "POST",
                endpointCategory: "campaign_create",
            });
        }
        return {
            id: candidate.id,
            name: typeof candidate.name === "string" ? candidate.name : input.name,
            subject: typeof candidate.subject === "string" ? candidate.subject : input.subject,
            status: typeof candidate.status === "string" ? candidate.status : "draft",
            ...(typeof candidate.type === "string" ? { type: candidate.type } : {}),
            lists: listIds(candidate.lists).length > 0 ? listIds(candidate.lists) : [...new Set(input.lists)],
            sendAt: typeof candidate.send_at === "string" ? candidate.send_at : (input.sendAt || null),
        };
    }

    async updateCampaignStatus(
        campaignId: number,
        status: "draft" | "scheduled" | "running" | "paused" | "cancelled"
    ): Promise<ListmonkCampaignSummary> {
        const payload = await this.request(`/api/campaigns/${campaignId}/status`, {
            method: "PUT",
            body: JSON.stringify({ status }),
        });
        const data = asRecord(asRecord(payload).data);
        const candidate = typeof data.id === "number" ? data : asRecord(payload);
        return {
            id: typeof candidate.id === "number" ? candidate.id : campaignId,
            name: typeof candidate.name === "string" ? candidate.name : `campaign_${campaignId}`,
            ...(typeof candidate.subject === "string" ? { subject: candidate.subject } : {}),
            status: typeof candidate.status === "string" ? candidate.status : status,
            lists: listIds(candidate.lists),
        };
    }

    async createAndSendCampaign(input: ListmonkCampaignInput): Promise<ListmonkCampaignSummary> {
        const created = await this.createCampaign(input);
        const targetStatus = input.sendAt ? "scheduled" : "running";
        return this.updateCampaignStatus(created.id, targetStatus);
    }

    async testCampaign(campaignId: number, subscribers: string[]): Promise<void> {
        if (subscribers.length === 0) {
            throw new ListmonkApiError("At least one test subscriber email is required", 400, {
                method: "POST",
                endpointCategory: "campaign_test",
            });
        }
        await this.request(`/api/campaigns/${campaignId}/test`, {
            method: "POST",
            body: JSON.stringify({ subscribers: subscribers.map(normalizeListmonkEmail) }),
        });
    }

    async getTemplates(): Promise<ListmonkTemplateSummary[]> {
        const payload = await this.request("/api/templates", { cache: "no-store" });
        const root = asRecord(payload);
        const data = root.data;
        const results = Array.isArray(data)
            ? data
            : Array.isArray(asRecord(data).results)
                ? asRecord(data).results as unknown[]
                : [];
        const templates: ListmonkTemplateSummary[] = [];
        for (const item of results) {
            const raw = asRecord(item);
            if (typeof raw.id === "number" && typeof raw.name === "string") {
                templates.push({
                    id: raw.id,
                    name: raw.name,
                    type: typeof raw.type === "string" ? raw.type : "campaign",
                    ...(typeof raw.subject === "string" ? { subject: raw.subject } : {}),
                    ...(typeof raw.is_default === "boolean" ? { isDefault: raw.is_default } : {}),
                });
            }
        }
        return templates;
    }

    async createTemplate(input: { name: string; type: "campaign" | "tx"; subject?: string; body: string }): Promise<ListmonkTemplateSummary> {
        const payload = await this.request("/api/templates", {
            method: "POST",
            body: JSON.stringify(input),
        });
        const data = asRecord(asRecord(payload).data);
        const candidate = typeof data.id === "number" ? data : asRecord(payload);
        if (typeof candidate.id !== "number") {
            throw new ListmonkApiError("Listmonk returned an invalid template response", undefined, {
                method: "POST",
                endpointCategory: "template_create",
            });
        }
        return {
            id: candidate.id,
            name: typeof candidate.name === "string" ? candidate.name : input.name,
            type: typeof candidate.type === "string" ? candidate.type : input.type,
            ...(typeof candidate.subject === "string" ? { subject: candidate.subject } : {}),
        };
    }

    async ensurePassthroughTxTemplateId(): Promise<number> {
        if (this.config.txTemplateId) return this.config.txTemplateId;
        const cached = cachedTxTemplateIds.get(this.config.baseUrl);
        if (cached) return cached;

        const existing = await this.getTemplates();
        const matched = existing.find((t) => t.type === "tx" && t.name === PASSTHROUGH_TX_TEMPLATE_NAME);
        if (matched) {
            cachedTxTemplateIds.set(this.config.baseUrl, matched.id);
            return matched.id;
        }

        const created = await this.createTemplate({
            name: PASSTHROUGH_TX_TEMPLATE_NAME,
            type: "tx",
            subject: "{{ .Tx.Data.subject }}",
            body: "{{ .Tx.Data.htmlContent | Safe }}",
        });
        cachedTxTemplateIds.set(this.config.baseUrl, created.id);
        return created.id;
    }

    async sendTransactional(input: ListmonkTransactionalInput): Promise<{ messageId: string | null; raw: unknown }> {
        const templateId = input.templateId ?? await this.ensurePassthroughTxTemplateId();
        const subscriberMode = input.subscriberMode || "fallback";
        const contentType = input.contentType || "html";
        const attachments = input.attachments || [];

        let payload: unknown;
        if (attachments.length > 0) {
            const form = new FormData();
            if (input.subscriberEmail) form.set("subscriber_email", normalizeListmonkEmail(input.subscriberEmail));
            if (input.subscriberEmails?.length) {
                for (const email of input.subscriberEmails) {
                    form.append("subscriber_emails", normalizeListmonkEmail(email));
                }
            }
            form.set("subscriber_mode", subscriberMode);
            form.set("template_id", String(templateId));
            form.set("content_type", contentType);
            if (input.fromEmail) form.set("from_email", input.fromEmail);
            if (input.subject) form.set("subject", input.subject);
            if (input.data) form.set("data", JSON.stringify(input.data));
            if (input.headers?.length) form.set("headers", JSON.stringify(input.headers));
            for (const attachment of attachments) {
                const bytes = Buffer.from(attachment.content, "base64");
                const blob = new Blob([bytes], { type: attachment.contentType || "application/octet-stream" });
                form.append("file", blob, attachment.name);
            }
            payload = await this.request("/api/tx", { method: "POST", body: form });
        } else {
            const body: Record<string, unknown> = {
                template_id: templateId,
                subscriber_mode: subscriberMode,
                content_type: contentType,
                ...(input.subscriberEmail ? { subscriber_email: normalizeListmonkEmail(input.subscriberEmail) } : {}),
                ...(input.subscriberEmails?.length
                    ? { subscriber_emails: input.subscriberEmails.map(normalizeListmonkEmail) }
                    : {}),
                ...(input.fromEmail ? { from_email: input.fromEmail } : {}),
                ...(input.subject ? { subject: input.subject } : {}),
                ...(input.data ? { data: input.data } : {}),
                ...(input.headers?.length ? { headers: input.headers } : {}),
            };
            payload = await this.request("/api/tx", {
                method: "POST",
                body: JSON.stringify(body),
            });
        }

        const root = asRecord(payload);
        const data = asRecord(root.data);
        const messageId = typeof data.message_id === "string"
            ? data.message_id
            : typeof root.messageId === "string"
                ? root.messageId
                : null;
        return { messageId, raw: payload };
    }

    async findByEmail(email: string): Promise<ListmonkSubscriber | null> {
        const normalizedEmail = normalizeListmonkEmail(email);
        const query = buildListmonkEmailQuery(normalizedEmail);
        const payload = await this.request(`/api/subscribers?${new URLSearchParams({ query, page: "1", per_page: "20" })}`, { cache: "no-store" });
        return readSubscriberList(payload).find((subscriber) => normalizeListmonkEmail(subscriber.email) === normalizedEmail) || null;
    }

    private async create(input: Omit<ListmonkSubscriber, "id">, preconfirmSubscriptions = false): Promise<ListmonkSubscriber> {
        const body = preconfirmSubscriptions ? { ...input, preconfirm_subscriptions: true } : input;
        return readSubscriber(await this.request("/api/subscribers", { method: "POST", body: JSON.stringify(body) }));
    }

    private async update(existing: ListmonkSubscriber, input: Omit<ListmonkSubscriber, "id">): Promise<ListmonkSubscriber> {
        return readSubscriber(await this.request(`/api/subscribers/${existing.id}`, { method: "PUT", body: JSON.stringify(input) }));
    }

    /**
     * Create a subscriber only when the address is absent. Unlike upsert(),
     * this method never updates an existing record, including after a create
     * race. It is intended for controlled, isolated provisioning flows.
     */
    async createIfAbsent(input: Omit<ListmonkSubscriber, "id">, preconfirmSubscriptions = false): Promise<{ subscriber: ListmonkSubscriber; action: "created" | "exists" }> {
        const normalizedEmail = normalizeListmonkEmail(input.email);
        const normalizedInput = { ...input, email: normalizedEmail, name: requiredSubscriberName(input.name, normalizedEmail) };
        const existing = await this.findByEmail(normalizedEmail);
        if (existing) return { subscriber: existing, action: "exists" };
        if (input.attribs?.sync_owner !== "energdive") {
            throw new ListmonkApiError("Energdive Listmonk creates require sync_owner=energdive");
        }
        try {
            return { subscriber: await this.create(normalizedInput, preconfirmSubscriptions), action: "created" };
        } catch (error) {
            // POST is not retried. If another writer created this address, the
            // caller receives an exists result rather than an implicit update.
            if (!(error instanceof ListmonkApiError) || (error.httpStatus !== 400 && error.httpStatus !== 409)) throw error;
            const racedSubscriber = await this.findByEmail(normalizedEmail);
            if (racedSubscriber) return { subscriber: racedSubscriber, action: "exists" };
            throw error;
        }
    }

    async upsert(
        input: Omit<ListmonkSubscriber, "id">,
        options: { removeListIds?: number[]; requiredSyncOwner?: "energdive"; preconfirmSubscriptions?: boolean } = { requiredSyncOwner: "energdive" }
    ): Promise<{ subscriber: ListmonkSubscriber; action: "created" | "updated" | "skipped_blocklisted" | "skipped_unowned" }> {
        const normalizedEmail = normalizeListmonkEmail(input.email);
        const normalizedInput = { ...input, email: normalizedEmail, name: requiredSubscriberName(input.name, normalizedEmail) };
        const existing = await this.findByEmail(normalizedInput.email);
        if (existing) return this.updateExisting(existing, normalizedInput, options);
        if (input.attribs?.sync_owner !== "energdive") {
            throw new ListmonkApiError("Energdive Listmonk creates require sync_owner=energdive");
        }
        try {
            return { subscriber: await this.create(normalizedInput, options.preconfirmSubscriptions === true), action: "created" };
        } catch (error) {
            // POST is never retried. A conflict can be a create race, so re-read
            // once and update only the subscriber returned by that lookup.
            if (!(error instanceof ListmonkApiError) || (error.httpStatus !== 400 && error.httpStatus !== 409)) throw error;
            const racedSubscriber = await this.findByEmail(normalizedInput.email);
            if (!racedSubscriber) throw error;
            return this.updateExisting(racedSubscriber, normalizedInput, options);
        }
    }

    async updateExisting(
        existing: ListmonkSubscriber,
        input: Omit<ListmonkSubscriber, "id">,
        options: { removeListIds?: number[]; requiredSyncOwner?: "energdive" }
    ): Promise<{ subscriber: ListmonkSubscriber; action: "updated" | "skipped_blocklisted" | "skipped_unowned" }> {
        if (isListmonkSubscriberSuppressed(existing, this.config)) return { subscriber: existing, action: "skipped_blocklisted" };
        // Historical list-level unsubscribe is also an opt-out. Never add a
        // marketing membership through profile/registration sync in this case.
        const marketingLists = [this.config.newsletterListId, this.config.registeredListId];
        if (input.lists?.some(id => marketingLists.includes(id)) &&
            existing.listMemberships?.some(m => marketingLists.includes(m.id) && m.subscriptionStatus?.toLowerCase() === "unsubscribed")) {
            return { subscriber: existing, action: "skipped_blocklisted" };
        }
        if (options.requiredSyncOwner && !isEnergdiveOwned(existing)) {
            reportListmonkReconciliationIssue({
                type: existing.attribs?.sync_owner ? "ownership_conflict" : "ownership_marker_missing",
                email: existing.email,
                detail: "Existing Listmonk subscriber is not owned by Energdive",
            });
            return { subscriber: existing, action: "skipped_unowned" };
        }
        const listsToRemove = new Set(options.removeListIds || []);
        const subscriber = await this.update(existing, {
            // Listmonk PUT replaces the object: retain data Energdive does not own.
            email: input.email,
            // The Listmonk API requires a full subscriber payload. Preserve a
            // non-empty provider name instead of replacing it with a fallback.
            name: requiredSubscriberName(existing.name, requiredSubscriberName(input.name, input.email)),
            status: existing.status || input.status,
            lists: [...new Set([...(existing.lists || []).filter((listId) => !listsToRemove.has(listId)), ...(input.lists || [])])],
            attribs: { ...asRecord(existing.attribs), ...asRecord(input.attribs) },
        });
        return { subscriber, action: "updated" };
    }

    async blocklistByEmail(email: string): Promise<"blocklisted" | "not_found"> {
        const subscriber = await this.findByEmail(email);
        if (!subscriber) return "not_found";
        await this.blocklist(subscriber);
        return "blocklisted";
    }

    async blocklist(subscriber: ListmonkSubscriber): Promise<void> {
        if (isBlocklisted(subscriber)) return;
        await this.request(`/api/subscribers/${subscriber.id}/blocklist`, { method: "PUT", body: "{}" });
    }

    async addToList(subscriber: ListmonkSubscriber, listId: number): Promise<void> {
        if (subscriber.lists?.includes(listId)) return;
        await this.request("/api/subscribers/lists", {
            method: "PUT",
            body: JSON.stringify({
                ids: [subscriber.id],
                action: "add",
                target_list_ids: [listId],
                status: "confirmed",
            }),
        });
    }
}

export interface RegisteredListmonkProfile {
    email?: string | null;
    first_name?: string | null;
    last_name?: string | null;
    onboarding_completed?: boolean | null;
    verification_status?: string | null;
    content_digest_opted_out?: boolean | null;
    preferred_frequency?: string | null;
    preferred_formats?: string[] | null;
    industries?: string[] | null;
    sub_industries?: string[] | null;
    communities?: string[] | null;
    sub_communities?: string[] | null;
    membership_id?: string | null;
    source?: string | null;
}

function validEmail(email: string | null | undefined): email is string {
    return Boolean(email && !email.trim().toLowerCase().endsWith("@phone.energdive.com"));
}

function displayName(profile: Pick<RegisteredListmonkProfile, "first_name" | "last_name">): string | undefined {
    const name = [profile.first_name, profile.last_name].filter((part): part is string => Boolean(part?.trim())).join(" ").trim();
    return name || undefined;
}

export function isRegisteredListmonkEligible(profile: RegisteredListmonkProfile): boolean {
    return validEmail(profile.email) && profile.onboarding_completed === true && profile.verification_status === "verified"
        && profile.content_digest_opted_out !== true && Boolean(normalizeListmonkFrequency(profile.preferred_frequency)) && Boolean(profile.preferred_formats?.length);
}

function registeredAttributes(profile: RegisteredListmonkProfile): ListmonkSubscriberAttributes {
    return {
        sync_owner: "energdive", subscriber_kind: "registered", registration_completed: true, verification_status: "verified", marketing_eligible: true,
        preferred_frequency: normalizeListmonkFrequency(profile.preferred_frequency), preferred_formats: profile.preferred_formats || [],
        industries: profile.industries || [], sub_industries: profile.sub_industries || [],
        communities: profile.communities || [], sub_communities: profile.sub_communities || [],
        membership_id: profile.membership_id || "", source: profile.source || "website",
    };
}

function enabledClient(): ListmonkClient | null {
    if (listmonkIsDisabled()) return null;
    return new ListmonkClient(getListmonkConfig());
}

export async function syncRegisteredUserToListmonk(profile: RegisteredListmonkProfile): Promise<"disabled" | "skipped_ineligible" | "created" | "updated" | "skipped_blocklisted" | "skipped_unowned"> {
    if (!isRegisteredListmonkEligible(profile)) return "skipped_ineligible";
    try {
        const client = enabledClient();
        if (!client) return "disabled";
        const config = getListmonkConfig();
        const result = await client.upsert(
            { email: normalizeListmonkEmail(profile.email!), name: displayName(profile), status: "enabled", lists: [config.registeredListId], attribs: registeredAttributes(profile) },
            // Lists 3 and 4 are Energdive-owned classifications. A completed
            // registration supersedes newsletter-only classification; every other
            // pre-existing membership remains intact.
            { removeListIds: [config.newsletterListId], requiredSyncOwner: "energdive" }
        );
        if ((result.action === "created" || result.action === "updated")
            && Array.isArray(result.subscriber.lists) && !result.subscriber.lists.includes(config.registeredListId)) {
            reportListmonkReconciliationIssue({ type: "membership_mismatch", email: profile.email!, expectedListId: config.registeredListId });
        }
        return result.action;
    } catch (error) {
        reportListmonkReconciliationIssue({ type: "sync_failed", email: profile.email!, detail: error instanceof Error ? error.name : "unknown_error" });
        throw error;
    }
}

export interface NewsletterListmonkSubscriber {
    email: string;
    frequency?: string;
    preferences?: string[];
    communities?: string[];
    subCommunities?: string[];
    source?: string;
}

/**
 * Historical-migration support only. Normal registration and newsletter routes
 * deliberately do not call this function: List 6 is tracking-only and is not
 * a marketing audience.
 */
export interface PartialListmonkSubscriber {
    email: string;
    name?: string;
    verificationStatus?: string;
    source?: string;
    attributes?: Record<string, unknown>;
}

export async function syncPartialSubscriberToListmonk(input: PartialListmonkSubscriber): Promise<"disabled" | "skipped_invalid_email" | "created" | "updated" | "skipped_blocklisted" | "skipped_unowned"> {
    if (!validEmail(input.email)) return "skipped_invalid_email";
    try {
        const client = enabledClient();
        if (!client) return "disabled";
        const config = getListmonkConfig();
        const result = await client.upsert({
            email: normalizeListmonkEmail(input.email),
            name: input.name,
            status: "enabled",
            lists: [config.partialListId],
            attribs: {
                ...(input.attributes || {}),
                sync_owner: "energdive",
                subscriber_kind: "partial",
                registration_completed: false,
                verification_status: input.verificationStatus || "unknown",
                source: input.source || "brevo_partial_migration",
            } satisfies ListmonkSubscriberAttributes,
        }, {
            // These are the only Energdive classification lists. Third-party
            // memberships are retained by ListmonkClient.updateExisting().
            removeListIds: [config.registeredListId, config.newsletterListId],
            requiredSyncOwner: "energdive",
        });
        return result.action;
    } catch (error) {
        reportListmonkReconciliationIssue({ type: "sync_failed", email: input.email, detail: error instanceof Error ? error.name : "unknown_error" });
        throw error;
    }
}

export type TrackingContactResult = "disabled" | "skipped_invalid_email" | "skipped_blocklisted" | "skipped_unowned" | "exists" | "created";

/** Live registration/lead tracking is create-only, never downgrades an existing subscriber.
 * Private single-opt-in lists only; no confirmation email, no campaign membership. */
export async function trackRegistrationContactInListmonk(input: PartialListmonkSubscriber, kind: "partial" | "holding" = "partial"): Promise<TrackingContactResult> {
    if (!validEmail(input.email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email.trim())) return "skipped_invalid_email";
    const client = enabledClient();
    if (!client) return "disabled";
    const config = getListmonkConfig();
    const existing = await client.findByEmail(input.email);
    const existingResult = (subscriber: ListmonkSubscriber): TrackingContactResult =>
        isListmonkSubscriberSuppressed(subscriber, config) ? "skipped_blocklisted" :
            isEnergdiveOwned(subscriber) ? "exists" : "skipped_unowned";
    if (existing) return existingResult(existing);
    const target = kind === "partial" ? config.partialListId : (config.holdingListId ?? 7);
    if ([config.registeredListId, config.newsletterListId, config.unsubscribersListId].includes(target)) {
        throw new Error("Unsafe Listmonk tracking list configuration");
    }
    const lists = await client.getLists();
    const list = lists.find(value => value.id === target);
    if (list?.type !== "private" || list.optin !== "single") throw new Error("Listmonk tracking list must be private and single opt-in");
    const result = await client.createIfAbsent({
        email: normalizeListmonkEmail(input.email), name: input.name, status: "enabled", lists: [target],
        attribs: {
            sync_owner: "energdive", subscriber_kind: kind === "partial" ? "partial" : "unclassified",
            registration_completed: false, verification_status: input.verificationStatus || "pending",
            marketing_eligible: false, source: input.source || "website",
        },
    }, true);
    return result.action === "created" ? "created" : existingResult(result.subscriber);
}

export type NewsletterProfileRefreshResult = "disabled" | "skipped_invalid_frequency" | "skipped_not_found" | "skipped_registered" | "skipped_blocklisted" | "skipped_unowned" | "updated";

/**
 * Refresh attributes for an already-owned newsletter-only subscriber. This is
 * deliberately update-only: a profile edit must not create, claim, promote,
 * or reactivate a Listmonk contact.
 */
export async function refreshNewsletterOnlyProfileInListmonk(profile: RegisteredListmonkProfile): Promise<NewsletterProfileRefreshResult> {
    const frequency = normalizeListmonkFrequency(profile.preferred_frequency);
    if (!frequency) return "skipped_invalid_frequency";
    if (!validEmail(profile.email)) return "skipped_not_found";
    try {
        const client = enabledClient();
        if (!client) return "disabled";
        const existing = await client.findByEmail(profile.email);
        if (!existing) return "skipped_not_found";
        if (!isEnergdiveOwned(existing)) {
            reportListmonkReconciliationIssue({
                type: existing.attribs?.sync_owner ? "ownership_conflict" : "ownership_marker_missing",
                email: profile.email,
                detail: "Profile refresh will not claim a manually managed Listmonk subscriber",
            });
            return "skipped_unowned";
        }
        if (existing.attribs?.subscriber_kind === "registered" || existing.attribs?.registration_completed === true) return "skipped_registered";

        const config = getListmonkConfig();
        const result = await client.updateExisting(existing, {
            email: normalizeListmonkEmail(profile.email),
            name: displayName(profile),
            status: "enabled",
            lists: [config.newsletterListId],
            attribs: {
                sync_owner: "energdive",
                subscriber_kind: "newsletter_only",
                registration_completed: false,
                verification_status: profile.verification_status || "not_applicable",
                preferred_frequency: frequency,
                preferred_formats: profile.preferred_formats || [],
                industries: profile.industries || [],
                sub_industries: profile.sub_industries || [],
                communities: profile.communities || [],
                sub_communities: profile.sub_communities || [],
                membership_id: profile.membership_id || "",
                source: profile.source || "website",
            } satisfies ListmonkSubscriberAttributes,
        }, { requiredSyncOwner: "energdive" });
        return result.action;
    } catch (error) {
        reportListmonkReconciliationIssue({ type: "sync_failed", email: profile.email, detail: error instanceof Error ? error.name : "unknown_error" });
        throw error;
    }
}

export async function syncNewsletterSubscriberToListmonk(input: NewsletterListmonkSubscriber): Promise<"disabled" | "skipped_invalid_frequency" | "skipped_registered" | "created" | "updated" | "skipped_blocklisted" | "skipped_unowned"> {
    const frequency = normalizeListmonkFrequency(input.frequency);
    if (!frequency) return "skipped_invalid_frequency";
    try {
        const client = enabledClient();
        if (!client) return "disabled";
        const existing = await client.findByEmail(input.email);
        if (existing && !isEnergdiveOwned(existing)) {
            reportListmonkReconciliationIssue({
                type: existing.attribs?.sync_owner ? "ownership_conflict" : "ownership_marker_missing",
                email: input.email,
                detail: "Newsletter sync will not claim a manually managed Listmonk subscriber",
            });
            return "skipped_unowned";
        }
        if (existing?.attribs?.subscriber_kind === "registered" || existing?.attribs?.registration_completed === true) return "skipped_registered";
        const config = getListmonkConfig();
        const result = await client.upsert({
            email: normalizeListmonkEmail(input.email), status: "enabled", lists: [config.newsletterListId],
            attribs: {
                sync_owner: "energdive", subscriber_kind: "newsletter_only", registration_completed: false, verification_status: "not_applicable",
                preferred_frequency: frequency, preferred_formats: input.preferences || [],
                communities: input.communities || [], sub_communities: input.subCommunities || [], source: input.source || "website",
            } satisfies ListmonkSubscriberAttributes,
        }, { requiredSyncOwner: "energdive" });
        if ((result.action === "created" || result.action === "updated")
            && Array.isArray(result.subscriber.lists) && !result.subscriber.lists.includes(config.newsletterListId)) {
            reportListmonkReconciliationIssue({ type: "membership_mismatch", email: input.email, expectedListId: config.newsletterListId });
        }
        return result.action;
    } catch (error) {
        reportListmonkReconciliationIssue({ type: "sync_failed", email: input.email, detail: error instanceof Error ? error.name : "unknown_error" });
        throw error;
    }
}

export async function blocklistListmonkSubscriber(email: string): Promise<"disabled" | "blocklisted" | "not_found" | "skipped_unowned"> {
    const client = enabledClient();
    if (!client) return "disabled";
    let operationFailureReported = false;
    try {
        const subscriber = await client.findByEmail(email);
        if (!subscriber) {
            reportListmonkReconciliationIssue({ type: "subscriber_not_found", email, detail: "No Listmonk subscriber exists for local unsubscribe" });
            return "not_found";
        }
        if (!isEnergdiveOwned(subscriber)) {
            reportListmonkReconciliationIssue({
                type: subscriber.attribs?.sync_owner ? "ownership_conflict" : "ownership_marker_missing",
                email,
                detail: "Unsubscribe sync will not modify a subscriber not owned by Energdive",
            });
            return "skipped_unowned";
        }

        const config = getListmonkConfig();
        let firstFailure: unknown;
        try {
            await client.blocklist(subscriber);
        } catch (error) {
            firstFailure = error;
            operationFailureReported = true;
            reportListmonkReconciliationIssue({ type: "blocklist_failed", email, detail: error instanceof Error ? error.name : "unknown_error" });
        }
        try {
            await client.addToList(subscriber, config.unsubscribersListId);
        } catch (error) {
            firstFailure ??= error;
            operationFailureReported = true;
            reportListmonkReconciliationIssue({ type: "unsubscriber_list_add_failed", email, detail: error instanceof Error ? error.name : "unknown_error" });
        }
        if (firstFailure) throw firstFailure;
        return "blocklisted";
    } catch (error) {
        // Operation-specific failures are already recorded above. Lookup and
        // configuration failures are represented as a blocklist failure.
        if (!operationFailureReported) {
            reportListmonkReconciliationIssue({ type: "blocklist_failed", email, detail: error instanceof Error ? error.name : "unknown_error" });
        }
        throw error;
    }
}
