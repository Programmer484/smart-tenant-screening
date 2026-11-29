"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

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
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { setError(j.error ?? "Something went wrong"); setBusy(false); return; }
    router.push(`/issues/${j.id}`);
  }

  return (
    <form onSubmit={submit} className="flex gap-2">
      <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200}
        placeholder="What's the problem? (e.g. Kitchen sink is leaking)"
        className="min-w-0 flex-1 rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20" />
      <button disabled={busy || !title.trim()} className="rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">
        Report a problem
      </button>
      {error && <p className="text-xs text-red-600">{error}</p>}
    </form>
  );
}
