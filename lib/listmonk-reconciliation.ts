import { createHash } from "node:crypto";

/**
 * Reconciliation is deliberately log-based: Energdive must not store Listmonk
 * state in its PostgreSQL database. Operators can query these structured log
 * events, correlate the fingerprint locally, and perform a separately
 * approved, controlled reconciliation against Listmonk.
 */
export type ListmonkReconciliationIssueType =
    | "sync_failed"
    | "blocklist_failed"
    | "unsubscriber_list_add_failed"
    | "subscriber_not_found"
    | "ownership_marker_missing"
    | "ownership_conflict"
    | "membership_mismatch";

export interface ListmonkReconciliationIssue {
    type: ListmonkReconciliationIssueType;
    emailFingerprint: string;
    detail?: string;
    expectedListId?: number;
}

export function listmonkEmailFingerprint(email: string): string {
    return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
}

export function reportListmonkReconciliationIssue(
    issue: Omit<ListmonkReconciliationIssue, "emailFingerprint"> & { email: string }
): ListmonkReconciliationIssue {
    const report: ListmonkReconciliationIssue = {
        type: issue.type,
        emailFingerprint: listmonkEmailFingerprint(issue.email),
        ...(issue.detail ? { detail: issue.detail } : {}),
        ...(issue.expectedListId ? { expectedListId: issue.expectedListId } : {}),
    };
    // Do not log addresses, tokens, provider response bodies, or credentials.
    console.warn("[LISTMONK_RECONCILIATION]", report);
    return report;
}
