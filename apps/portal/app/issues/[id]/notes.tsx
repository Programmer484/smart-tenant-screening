"use client";
import { useState } from "react";
import { button, inputClass, Notice, timeAgo } from "../../ui";

export type Note = { id: number; author_name: string; body: string; created_at: string };

/** Staff-only notes on one issue. Never shown to the resident or sent to the assistant. */
export default function StaffNotes({ issueId, notes, onAdded }: { issueId: string; notes: Note[]; onAdded: () => Promise<void> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (!text.trim() || busy) return;
    setBusy(true); setError("");
    const res = await fetch(`/api/issues/${issueId}/notes`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: text }),
    }).catch(() => null);
    if (res?.ok) { setText(""); await onAdded(); }
    else setError((await res?.json().catch(() => null))?.error ?? "Couldn't save the note");
    setBusy(false);
  }

  return (
    <div className="space-y-2 border-t border-black/10 pt-3">
      <div>
        <p className="font-medium">Private notes</p>
        <p className="text-xs text-ink/60">Only staff see these. Not shown to the resident or the assistant.</p>
      </div>
      {notes.length > 0 && (
        <ul className="space-y-2">
          {notes.map((n) => (
            <li key={n.id} className="rounded-lg bg-amber-50 px-3 py-2">
              <p className="whitespace-pre-wrap text-ink">{n.body}</p>
              <p suppressHydrationWarning className="mt-1 text-[11px] text-ink/50">{n.author_name} · {timeAgo(n.created_at)}</p>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className="space-y-2">
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} maxLength={4000}
          aria-label="New private note" placeholder="e.g. Quote over $500, approve by phone first" className={inputClass} />
        <button className={button.secondary} disabled={busy || !text.trim()}>{busy ? "Saving…" : "Add note"}</button>
      </form>
      {error && <Notice tone="red">{error}</Notice>}
    </div>
  );
}
