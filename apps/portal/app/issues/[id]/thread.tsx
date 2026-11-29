"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";

type Issue = {
  id: string; title: string; resolution: string; responder: string; urgency: string | null;
  summary: string | null; recommended_action: string | null; staff_reason: string | null;
};
type Msg = { id: string; seq: number; author_kind: string; author_name: string; body: string; attachments: string[] };
type Draft = { clientId: string; body: string; files: File[]; paths: string[]; error?: string };

const btn = "rounded-lg border border-teal-800/20 bg-white px-3 py-1.5 text-sm font-medium text-teal-800 hover:opacity-90 disabled:opacity-50";

export default function Thread({ initialIssue, isStaff, urgentContact }: { initialIssue: Issue; isStaff: boolean; urgentContact: string }) {
  const id = initialIssue.id;
  const [issue, setIssue] = useState(initialIssue);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/issues/${id}`, { cache: "no-store" }).catch(() => null);
    if (!res?.ok) return;
    const j = await res.json();
    setIssue(j.issue);
    setMsgs((old) => {
      const m = new Map(old.map((x) => [x.id, x]));
      for (const x of j.messages as Msg[]) m.set(x.id, x);
      return [...m.values()].sort((a, b) => a.seq - b.seq);
    });
  }, [id]);

  useEffect(() => {
    const t0 = setTimeout(refresh, 0);
    const t = setInterval(() => { if (document.visibilityState === "visible") refresh(); }, 2500);
    return () => { clearTimeout(t0); clearInterval(t); };
  }, [refresh]);

  useEffect(() => { bottom.current?.scrollIntoView({ block: "end" }); }, [msgs.length, draft]);

  async function send(d: Draft) {
    setSending(true);
    setDraft({ ...d, error: undefined });
    try {
      const supabase = createClient();
      while (d.paths.length < d.files.length) {
        const f = d.files[d.paths.length];
        const path = `${id}/${crypto.randomUUID()}.${(f.name.split(".").pop() || "jpg").toLowerCase()}`;
        const { error } = await supabase.storage.from("portal-attachments").upload(path, f, { contentType: f.type });
        if (error) throw new Error(error.message);
        d.paths.push(path);
      }
      const res = await fetch(`/api/issues/${id}/messages`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: d.clientId, body: d.body, paths: d.paths }),
      });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? "Send failed");
      setDraft(null);
      await refresh();
    } catch (e) {
      setDraft({ ...d, error: e instanceof Error ? e.message : "Send failed" });
    }
    setSending(false);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if ((!text.trim() && !files.length) || sending || draft) return;
    send({ clientId: crypto.randomUUID(), body: text.trim(), files, paths: [] });
    setText(""); setFiles([]);
    if (fileInput.current) fileInput.current.value = "";
  }

  async function act(path: string, body?: object) {
    setNote("");
    const res = await fetch(`/api/issues/${id}/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) setNote(j.error ?? "Failed");
    else if (path === "takeover" && !j.ok) setNote(`Already handled by ${j.manager_name}`);
    await refresh();
  }

  const lastUser = [...msgs].reverse().find((m) => m.author_kind !== "system");
  const banner =
    issue.responder === "waiting_staff" ? "Waiting for property staff — you can keep adding details."
    : issue.responder === "manager" ? "A property manager is handling this conversation."
    : lastUser?.author_kind === "resident" ? "Assistant is replying…" : "";

  const bubble = (m: Msg) => (
    <>
      {m.body && <p className="whitespace-pre-wrap">{m.body}</p>}
      {m.attachments.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {m.attachments.map((p) => (
            <a key={p} href={`/api/attachments/${p}`} target="_blank" rel="noreferrer">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/api/attachments/${p}`} alt="attachment" className="h-24 w-24 rounded object-cover" />
            </a>
          ))}
        </div>
      )}
    </>
  );

  return (
    <main className="mx-auto flex max-w-4xl flex-col gap-4 p-4 md:flex-row-reverse md:items-start">
      {isStaff && (
        <aside className="space-y-2 rounded-lg border border-black/10 bg-white p-3 text-sm md:sticky md:top-4 md:w-72 md:shrink-0">
          <p className="font-semibold">Staff panel</p>
          <p><b>Urgency:</b> {issue.urgency ?? "—"}</p>
          <p><b>Summary:</b> {issue.summary ?? "—"}</p>
          <p><b>Recommended action:</b> {issue.recommended_action ?? "—"}</p>
          <p><b>Why staff:</b> {issue.staff_reason ?? "—"}</p>
          <p><b>Resolution:</b> {issue.resolution}</p>
          <div className="flex flex-wrap gap-2">
            {issue.responder !== "manager" && <button className={btn} onClick={() => act("takeover")}>Take over</button>}
            {issue.responder === "manager" && <button className={btn} onClick={() => act("return")}>Return to assistant</button>}
            <button className={btn} onClick={() => act("resolution", { resolution: issue.resolution === "resolved" ? "open" : "resolved" })}>
              {issue.resolution === "resolved" ? "Reopen" : "Mark resolved"}
            </button>
          </div>
          {note && <p className="text-xs text-red-600">{note}</p>}
        </aside>
      )}

      <section className="flex min-w-0 flex-1 flex-col gap-3">
        <h1 className="text-lg font-semibold">{issue.title}</h1>
        {issue.urgency === "emergency" && urgentContact && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
            <p className="font-semibold">This looks urgent. Contact:</p>
            <p className="whitespace-pre-wrap">{urgentContact}</p>
          </div>
        )}
        {banner && <p className="rounded-lg bg-teal-50 px-3 py-2 text-sm text-teal-800">{banner}</p>}

        <div className="flex flex-col gap-2">
          {msgs.map((m) =>
            m.author_kind === "system" ? (
              <p key={m.id} className="text-center text-xs text-black/40">{m.body}</p>
            ) : (
              <div key={m.id} className={`max-w-[85%] rounded-xl border border-black/10 px-3 py-2 text-sm ${m.author_kind === "resident" ? "self-end bg-teal-800 text-white" : "self-start bg-white"}`}>
                {m.author_kind !== "resident" && <p className="text-xs font-medium text-black/50">{m.author_name}</p>}
                {bubble(m)}
              </div>
            ),
          )}
          {draft && (
            <div className="max-w-[85%] self-end rounded-xl border border-dashed border-black/20 bg-white px-3 py-2 text-sm">
              <p className="whitespace-pre-wrap">{draft.body}{draft.files.length > 0 && ` (${draft.files.length} photo${draft.files.length > 1 ? "s" : ""})`}</p>
              {draft.error ? (
                <p className="text-xs text-red-600">
                  {draft.error}{" "}
                  <button className="font-medium underline" onClick={() => send(draft)} disabled={sending}>Retry</button>{" "}
                  <button className="underline" onClick={() => setDraft(null)}>Discard</button>
                </p>
              ) : <p className="text-xs text-black/40">Sending…</p>}
            </div>
          )}
          <div ref={bottom} />
        </div>

        <form onSubmit={submit} className="space-y-2">
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={3} maxLength={8000} placeholder="Type a message…"
            className="w-full rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20" />
          <div className="flex items-center gap-2">
            <input ref={fileInput} type="file" accept="image/*" multiple className="min-w-0 flex-1 text-xs"
              onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 6))} />
            <button disabled={sending || !!draft || (!text.trim() && !files.length)}
              className="rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">Send</button>
          </div>
        </form>
      </section>
    </main>
  );
}
