"use client";

import { useEffect, useState } from "react";

type PreferredSourceApi = {
  init: () => void;
};

declare global {
  interface Window {
    PREFERRED_SOURCE?: {
      api?: PreferredSourceApi;
      ready?: () => Promise<PreferredSourceApi>;
    };
  }
}

type PreferredSourceButtonProps = {
  /** Uses Google's light theme unless a dark surface requires otherwise. */
  theme?: "light" | "dark";
  /** Overrides Google's browser-language detection (for example, "en"). */
  lang?: string;
  className?: string;
};

/**
 * Google's declarative Preferred Sources control. The global publisher script
 * is loaded once in the root layout and discovers this element at runtime.
 */
export function PreferredSourceButton({
  theme = "light",
  lang,
  className,
}: PreferredSourceButtonProps) {
  // A third-party script mutates its declarative target as soon as it finds
  // it. Keep that target out of the SSR/initial hydration tree entirely.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (!mounted) return;
    let active = true;
    const ready = window.PREFERRED_SOURCE?.ready?.();
    // If the script loads later, its normal discovery pass will initialize
    // the target. If already loaded, explicitly discover the mounted target.
    void ready?.then((preferredSource) => {
      if (active) preferredSource.init();
    }).catch(() => {});
    return () => { active = false; };
  }, [mounted, theme, lang]);

  return (
    <div className={className}>
      {mounted && (
        <div
          key={theme + ":" + (lang || "")}
          google-add-preferred-source-btn=""
          data-theme={theme}
          {...(lang ? { "data-lang": lang } : {})}
        />
      )}
    </div>
  );
}
