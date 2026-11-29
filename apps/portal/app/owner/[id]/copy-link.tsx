"use client";
import { useState } from "react";
import { button } from "../../ui";

export function CopyLink({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button type="button" className={button.secondary} onClick={async () => {
      try { await navigator.clipboard.writeText(text); setCopied(true); } catch { /* user can select the link below */ }
    }}>
      {copied ? "Copied" : "Copy link"}
    </button>
  );
}
