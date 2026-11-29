"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { button, Field, inputClass, Notice } from "./ui";

export default function ReportForm({ tenancyId }: { tenancyId: string }) {
  const router = useRouter();
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    const res = await fetch("/api/issues", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ tenancyId, title }),
    }).catch(() => null);
    const j = await res?.json().catch(() => ({}));
    if (!res?.ok) { setError(j?.error ?? "Something went wrong. Please try again."); setBusy(false); return; }
    router.push(`/issues/${j.id}`);
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <Field label="What's wrong?" hint="A short title — you'll add details and photos next.">
        <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} className={inputClass}
          placeholder="e.g. Kitchen sink is leaking" />
      </Field>
      {error && <Notice tone="red">{error}</Notice>}
      <button disabled={busy || !title.trim()} className={button.primary}>{busy ? "Starting…" : "Start report"}</button>
    </form>
  );
}
