"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { button, inputClass, Notice } from "./ui";

export default function ReportForm({ tenancyId }: { tenancyId: string }) {
  const router = useRouter();
  const [message, setMessage] = useState("");
  const requestId = useRef("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!message.trim() || busy) return;
    requestId.current ||= crypto.randomUUID();
    setBusy(true);
    setError("");
    const res = await fetch("/api/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenancyId, message, clientId: requestId.current }),
    }).catch(() => null);
    const j = await res?.json().catch(() => ({}));
    if (!res?.ok) { setError(j?.error ?? "Something went wrong. Please try again."); setBusy(false); return; }
    router.push(`/issues/${j.id}`);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <textarea aria-label="First message" value={message} onChange={(e) => setMessage(e.target.value)}
        rows={3} maxLength={8000} disabled={busy} className={inputClass}
        placeholder="What can we help with?" />
      {error && <Notice tone="red">{error}</Notice>}
      <button disabled={busy || !message.trim()} className={button.primary}>{busy ? "Sending…" : "Send message"}</button>
    </form>
  );
}
