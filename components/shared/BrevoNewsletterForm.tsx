"use client";

import { useState, type FormEvent } from "react";

type Confetti = (
    idOrOptions: string | Record<string, unknown>,
    options?: Record<string, unknown>
) => void;

declare global {
    interface Window {
        confetti?: Confetti;
        __energdiveConfettiPromise?: Promise<Confetti | null>;
    }
}

async function fireSubscriptionConfetti() {
    if (!window.__energdiveConfettiPromise) {
        window.__energdiveConfettiPromise = new Promise((resolve) => {
            const existing = document.querySelector<HTMLScriptElement>('script[data-energdive-confetti="true"]');
            if (existing) {
                existing.addEventListener("load", () => resolve(window.confetti ?? null), { once: true });
                return;
            }

            const script = document.createElement("script");
            script.src = "https://cdn.jsdelivr.net/npm/@tsparticles/confetti@4.2.1/tsparticles.confetti.bundle.min.js";
            script.async = true;
            script.dataset.energdiveConfetti = "true";
            script.onload = () => resolve(window.confetti ?? null);
            script.onerror = () => resolve(null);
            document.head.appendChild(script);
        });
    }

    const confetti = window.confetti ?? await window.__energdiveConfettiPromise;
    if (!confetti) return;

    confetti({
        particleCount: 120,
        spread: 75,
        startVelocity: 42,
        origin: { y: 0.65 },
        colors: ["#00A651", "#00C853", "#ffffff", "#f4c430"],
    });
}

/**
 * Shared newsletter subscription form.
 *
 * Submits directly to `/api/subscribe` (which persists to PostgreSQL and syncs
 * to Listmonk) without any external Brevo form script or stylesheet dependency.
 *
 * @param variant  "dark" (dark background, e.g. footer / article CTA) or
 *                 "light" (white background, e.g. sidebar / newsletter page).
 * @param source   Value sent as `source` to /api/subscribe for analytics.
 * @param formId   Unique suffix so multiple forms on the same page
 *                 don't clash on DOM ids. Defaults to "default".
 */
export function BrevoNewsletterForm({
    variant = "dark",
    source = "Newsletter Form",
    formId = "default",
}: {
    variant?: "dark" | "light";
    source?: string;
    formId?: string;
}) {
    const [email, setEmail] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [status, setStatus] = useState<"idle" | "success" | "error">("idle");
    const [errorMessage, setErrorMessage] = useState("Your subscription could not be saved. Please try again.");

    const isDark = variant === "dark";

    const emailId = `EMAIL-${formId}`;
    const sibFormId = `sib-form-${formId}`;
    const sibContainerId = `sib-container-${formId}`;
    const successId = `success-message-${formId}`;
    const errorId = `error-message-${formId}`;

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const normalizedEmail = email.trim().toLowerCase();
        if (!normalizedEmail || submitting) return;

        setSubmitting(true);
        setStatus("idle");

        try {
            const response = await fetch("/api/subscribe", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    email: normalizedEmail,
                    frequency: "Daily x1",
                    preferences: ["News Briefing"],
                    communities: [],
                    subCommunities: [],
                    source,
                    subscribedFromUrl: window.location.href,
                    subscribedFromTitle: document.title,
                }),
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok || result.success === false) {
                throw new Error(
                    typeof result.error === "string" && result.error.trim()
                        ? result.error
                        : "Your subscription could not be saved. Please try again."
                );
            }

            setEmail("");
            setStatus("success");
            void fireSubscriptionConfetti();
        } catch (err) {
            setErrorMessage(
                err instanceof Error && err.message
                    ? err.message
                    : "Your subscription could not be saved. Please try again."
            );
            setStatus("error");
        } finally {
            setSubmitting(false);
        }
    };

    const wrapperClass = isDark ? "brevo-form-dark" : "brevo-form-light";

    return (
        <>
            <style jsx global>{`
                /* ─── Dark variant (footer, article CTA) ─── */
                .brevo-form-dark .sib-form {
                    background-color: transparent !important;
                }
                .brevo-form-dark .sib-container--large {
                    max-width: 100% !important;
                    background-color: transparent !important;
                    border: none !important;
                    padding: 0 !important;
                }
                .brevo-form-dark .sib-form input.input {
                    width: 100% !important;
                    background-color: rgba(255,255,255,0.04) !important;
                    color: #000 !important;
                    border: 1px solid rgba(255,255,255,0.06) !important;
                    border-radius: 8px !important;
                    padding: 10px 16px !important;
                    font-size: 13px !important;
                    font-family: inherit !important;
                    outline: none !important;
                    box-sizing: border-box !important;
                }
                .brevo-form-dark .sib-form input.input::placeholder {
                    color: #6b7280 !important;
                }
                .brevo-form-dark .sib-form input.input:focus {
                    border-color: #00A651 !important;
                }
                .brevo-form-dark .sib-form-block__button {
                    width: 100% !important;
                    background-color: #00A651 !important;
                    color: #fff !important;
                    font-weight: 700 !important;
                    font-size: 13px !important;
                    padding: 10px 0 !important;
                    border-radius: 8px !important;
                    border: none !important;
                    cursor: pointer !important;
                    font-family: inherit !important;
                    text-align: center !important;
                    transition: background-color 0.2s !important;
                }
                .brevo-form-dark .sib-form-block__button:hover {
                    background-color: #008F46 !important;
                }
                .brevo-form-dark .sib-form-message-panel {
                    max-width: 100% !important;
                    border-radius: 8px !important;
                    font-size: 12px !important;
                    padding: 10px 12px !important;
                    border: 1px solid !important;
                    margin-bottom: 8px !important;
                }

                /* ─── Light variant (sidebar, newsletter page) ─── */
                .brevo-form-light .sib-form {
                    background-color: transparent !important;
                }
                .brevo-form-light .sib-container--large {
                    max-width: 100% !important;
                    background-color: transparent !important;
                    border: none !important;
                    padding: 0 !important;
                }
                .brevo-form-light .sib-form input.input {
                    width: 100% !important;
                    background-color: #f8fafc !important;
                    color: #0f172a !important;
                    border: 1px solid #e2e8f0 !important;
                    border-radius: 12px !important;
                    padding: 14px 16px !important;
                    font-size: 14px !important;
                    font-family: inherit !important;
                    outline: none !important;
                    box-sizing: border-box !important;
                }
                .brevo-form-light .sib-form input.input::placeholder {
                    color: #94a3b8 !important;
                }
                .brevo-form-light .sib-form input.input:focus {
                    border-color: #00C853 !important;
                    background-color: #fff !important;
                    box-shadow: 0 0 0 2px rgba(0,200,83,0.15) !important;
                }
                .brevo-form-light .sib-form-block__button {
                    width: 100% !important;
                    background-color: #00C853 !important;
                    color: #fff !important;
                    font-weight: 700 !important;
                    font-size: 14px !important;
                    padding: 14px 0 !important;
                    border-radius: 12px !important;
                    border: none !important;
                    cursor: pointer !important;
                    font-family: inherit !important;
                    text-align: center !important;
                    transition: background-color 0.2s !important;
                }
                .brevo-form-light .sib-form-block__button:hover {
                    background-color: #00b347 !important;
                }
                .brevo-form-light .sib-form-message-panel {
                    max-width: 100% !important;
                    border-radius: 12px !important;
                    font-size: 13px !important;
                    padding: 12px 14px !important;
                    border: 1px solid !important;
                    margin-bottom: 10px !important;
                }
            `}</style>
            <div className={wrapperClass}>
                <div className="sib-form" style={{ textAlign: "center", backgroundColor: "transparent" }}>
                    <div className="sib-form-container">
                        {status === "error" && (
                            <div
                                id={errorId}
                                className="sib-form-message-panel"
                                style={{
                                    fontFamily: "Helvetica, sans-serif",
                                    fontSize: "12px",
                                    textAlign: "left",
                                    color: isDark ? "#ff6b6b" : "#dc2626",
                                    backgroundColor: isDark ? "rgba(255,77,77,0.1)" : "#fef2f2",
                                    borderColor: isDark ? "#ff4949" : "#fca5a5",
                                    borderRadius: isDark ? "8px" : "12px",
                                    maxWidth: "100%",
                                }}
                            >
                                <div className="flex items-center gap-2">
                                    <span className="sib-form-message-panel__inner-text">{errorMessage}</span>
                                </div>
                            </div>
                        )}
                        {status === "success" && (
                            <div
                                id={successId}
                                className="sib-form-message-panel"
                                style={{
                                    fontFamily: "Helvetica, sans-serif",
                                    fontSize: "12px",
                                    textAlign: "left",
                                    color: isDark ? "#00A651" : "#15803d",
                                    backgroundColor: isDark ? "rgba(0,166,81,0.1)" : "#f0fdf4",
                                    borderColor: isDark ? "#00A651" : "#86efac",
                                    borderRadius: isDark ? "8px" : "12px",
                                    maxWidth: "100%",
                                }}
                            >
                                <div className="flex items-center gap-2">
                                    <span className="sib-form-message-panel__inner-text">
                                        Your subscription has been successful.
                                    </span>
                                </div>
                            </div>
                        )}
                        {status !== "success" && (
                            <div
                                id={sibContainerId}
                                className="sib-container--large sib-container--vertical"
                                style={{
                                    maxWidth: "100%",
                                    textAlign: "center",
                                    backgroundColor: "transparent",
                                    borderWidth: 0,
                                    direction: "ltr" as const,
                                }}
                            >
                                <form id={sibFormId} onSubmit={handleSubmit}>
                                    <div style={{ padding: "4px 0" }}>
                                        <div className="sib-input sib-form-block">
                                            <div className="form__entry entry_block">
                                                <div className="form__label-row">
                                                    <div className="entry__field">
                                                        <input
                                                            className="input"
                                                            type="email"
                                                            id={emailId}
                                                            name="EMAIL"
                                                            autoComplete="email"
                                                            placeholder={isDark ? "Enter your email" : "you@company.com"}
                                                            value={email}
                                                            onChange={(e) => setEmail(e.target.value)}
                                                            disabled={submitting}
                                                            required
                                                        />
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    <div style={{ padding: "4px 0" }}>
                                        <div className="sib-form-block" style={{ textAlign: "left" }}>
                                            <button
                                                className="sib-form-block__button"
                                                disabled={submitting}
                                                style={{
                                                    fontFamily: "inherit",
                                                    fontSize: isDark ? "13px" : "14px",
                                                    fontWeight: 700,
                                                    textAlign: "center",
                                                    color: "#FFFFFF",
                                                    backgroundColor: isDark ? "#00A651" : "#00C853",
                                                    borderWidth: 0,
                                                    borderRadius: isDark ? "8px" : "12px",
                                                    opacity: submitting ? 0.7 : 1,
                                                }}
                                                type="submit"
                                            >
                                                {submitting ? "SUBSCRIBING..." : "SUBSCRIBE"}
                                            </button>
                                        </div>
                                    </div>
                                </form>
                            </div>
                        )}
                    </div>
                </div>
            </div>
        </>
    );
}
