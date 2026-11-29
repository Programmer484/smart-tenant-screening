"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import StaffNotes, { type Note } from "./notes";
import { createClient } from "@/lib/supabase/client";
import { button, Card, inputClass, Notice, Page, PageHeader, StatusBadge, timeAgo, UrgencyBadge } from "../../ui";

type Issue = {
  id: string; title: string; resolution: string; responder: string; urgency: string | null;
  summary: string | null; recommended_action: string | null; staff_reason: string | null; created_at: string;
};
type Msg = { id: string; seq: number; author_kind: string; author_name: string; body: string; attachments: string[]; created_at: string };
type Draft = { clientId: string; body: string; files: File[]; paths: string[]; error?: string };

export default function Thread({ initialIssue, initialMessages, initialNotes, isStaff, urgentContact, propertyName, unitLabel, managerName }: {
  initialIssue: Issue; initialMessages: Msg[]; initialNotes: Note[]; isStaff: boolean; urgentContact: string;
  propertyName: string; unitLabel: string; managerName?: string;
}) {
  const id = initialIssue.id;
  const [issue, setIssue] = useState(initialIssue);
  const [msgs, setMsgs] = useState<Msg[]>(initialMessages);
  const [notes, setNotes] = useState<Note[]>(initialNotes);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [sending, setSending] = useState(false);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [note, setNote] = useState<{ tone: "red" | "amber"; text: string } | null>(null);
  const [acting, setActing] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const previews = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => previews.forEach(URL.revokeObjectURL), [previews]);

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/issues/${id}`, { cache: "no-store" }).catch(() => null);
    if (!res?.ok) return;
    const j = await res.json();
    setIssue(j.issue);
    setNotes(j.notes ?? []);
    setMsgs((old) => {
      const m = new Map(old.map((x) => [x.id, x]));
      for (const x of j.messages as Msg[]) m.set(x.id, x);
      return [...m.values()].sort((a, b) => a.seq - b.seq);
    });
  }, [id]);

  useEffect(() => {
    const t = setInterval(() => { if (document.visibilityState === "visible") refresh(); }, 2500);
    return () => clearInterval(t);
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

  const canSend = !sending && !draft && (!!text.trim() || !!files.length);
  function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (!canSend) return;
    send({ clientId: crypto.randomUUID(), body: text.trim(), files, paths: [] });
    setText(""); setFiles([]);
    if (fileInput.current) fileInput.current.value = "";
    if (box.current) box.current.style.height = "auto";
  }

  async function act(path: string, body?: object) {
    setNote(null); setActing(true);
    const res = await fetch(`/api/issues/${id}/${path}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
    }).catch(() => null);
    const j = await res?.json().catch(() => ({}));
    if (!res?.ok) setNote({ tone: "red", text: j?.error ?? "That didn't work. Please try again." });
    else if (path === "takeover" && !j.ok) setNote({ tone: "amber", text: `Already handled by ${j.manager_name}` });
    await refresh();
    setActing(false);
  }

  const lastUser = [...msgs].reverse().find((m) => m.author_kind !== "system");
  const mgrName = [...msgs].reverse().find((m) => m.author_kind === "manager")?.author_name || managerName;
  const resolved = issue.resolution === "resolved";
  const typing = !resolved && issue.responder === "assistant" && lastUser?.author_kind === "resident";
  const status = resolved
    ? (isStaff ? "This issue is resolved. Reopen it if the problem comes back." : "This issue is marked resolved. Reply if it's not fixed — that reopens it.")
    : issue.responder === "waiting_staff"
      ? (isStaff ? "This needs a person. Take over to reply and pause the assistant." : "We've passed this to your property staff. Add any details here — they'll see them.")
      : issue.responder === "manager"
        ? (isStaff ? `${mgrName ?? "A manager"} is handling this. The assistant is paused.` : mgrName ? `${mgrName} from your property team is handling this.` : "Your property team is handling this.")
        : isStaff ? "The assistant is handling this. Take over to reply yourself." : null;
  // The viewer's side sits on the right in green: staff see managers and the assistant there,
  // residents see their own messages there. The other side is on the left in white.
  const ourSide = (m: Msg) => (isStaff ? m.author_kind !== "resident" : m.author_kind === "resident");
  const bubble = (m: Msg) =>
    !ourSide(m) ? "self-start border border-black/10 bg-white"
    : m.author_kind === "assistant" ? "self-end border border-teal-200 bg-teal-50 text-teal-950"
    : "self-end bg-teal-800 text-white";
  const dark = (m: Msg) => ourSide(m) && m.author_kind !== "assistant";
  // Name every bubble except the resident's own messages (they know who they are).
  const showName = (m: Msg) => !(m.author_kind === "resident" && !isStaff);

  const photos = (m: { attachments: string[] }) => m.attachments.length > 0 && (
    <div className="mt-1 flex flex-wrap gap-1.5">
      {m.attachments.map((p, i) => (
        <a key={p} href={`/api/attachments/${p}`} target="_blank" rel="noreferrer" aria-label={`Open photo ${i + 1} full size`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={`/api/attachments/${p}`} alt={`Photo ${i + 1} attached to message`} className="h-24 w-24 rounded-lg object-cover" />
        </a>
      ))}
    </div>
  );

  return (
    <Page>
      <PageHeader back={isStaff ? { href: "/inbox", label: "Inbox" } : { href: "/", label: "Home" }}
        title={issue.title}
        description={<span suppressHydrationWarning>{[propertyName, unitLabel && `Unit ${unitLabel}`, `reported ${timeAgo(issue.created_at)}`].filter(Boolean).join(" · ")}</span>} />
      <div className="flex flex-wrap gap-2">
        <StatusBadge issue={issue} forStaff={isStaff} managerName={mgrName} />
        <UrgencyBadge value={issue.urgency} />
      </div>
      {issue.urgency === "emergency" && urgentContact && (
        <Notice tone="red" title="If anyone is in danger, call 911">{urgentContact}</Notice>
      )}

      <div className="flex flex-col gap-4 md:flex-row-reverse md:items-start">
        {isStaff && (
          <aside className="md:sticky md:top-4 md:w-72 md:shrink-0">
            <Card title="For staff">
              <div className="space-y-3 text-sm">
                <div><p className="font-medium">Summary</p><p className="text-ink/70">{issue.summary ?? "Not written yet."}</p></div>
                <div><p className="font-medium">Suggested next step</p><p className="text-ink/70">{issue.recommended_action ?? "None yet."}</p></div>
                {issue.staff_reason && <div><p className="font-medium">Why it needs staff</p><p className="text-ink/70">{issue.staff_reason}</p></div>}
                <div className="flex items-center gap-2"><span className="font-medium">Urgency</span><UrgencyBadge value={issue.urgency} /></div>
                <div className="space-y-3 border-t border-black/10 pt-3">
                  {issue.responder !== "manager" ? (
                    <div className="space-y-1">
                      <button className={button.primary} disabled={acting} onClick={() => act("takeover")}>Take over</button>
                      <p className="text-xs text-ink/60">Pauses the assistant. Residents see your name.</p>
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <button className={button.secondary} disabled={acting} onClick={() => act("return")}>Hand back to assistant</button>
                      <p className="text-xs text-ink/60">The assistant takes over replying again.</p>
                    </div>
                  )}
                  <div className="space-y-1">
                    <button className={button.secondary} disabled={acting}
                      onClick={() => act("resolution", { resolution: resolved ? "open" : "resolved" })}>{resolved ? "Reopen" : "Mark resolved"}</button>
                    <p className="text-xs text-ink/60">{resolved ? "Puts this back in the open list." : "Moves it to the resolved list."}</p>
                  </div>
                </div>
                {note && <Notice tone={note.tone}>{note.text}</Notice>}
                <StaffNotes issueId={id} notes={notes} onAdded={refresh} />
              </div>
            </Card>
          </aside>
        )}

        <section className="flex min-w-0 flex-1 flex-col gap-3">
          <div className="flex flex-col gap-2">
            {msgs.map((m) =>
              m.author_kind === "system" ? (
                <p key={m.id} className="py-1 text-center text-xs text-ink/50">{m.body}</p>
              ) : (
                <div key={m.id} className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${bubble(m)}`}>
                  {showName(m) && <p className={`text-xs font-medium ${dark(m) ? "text-white/70" : "text-ink/60"}`}>{m.author_kind === "assistant" ? "Assistant" : m.author_name}</p>}
                  {m.body && <p className="whitespace-pre-wrap">{m.body}</p>}
                  {photos(m)}
                  <p suppressHydrationWarning className={`mt-1 text-[11px] ${dark(m) ? "text-white/70" : "text-ink/50"}`}>{timeAgo(m.created_at)}</p>
                </div>
              ),
            )}
            {draft && (
              <div className="max-w-[85%] space-y-2 self-end rounded-2xl border border-dashed border-black/20 bg-white px-3 py-2 text-sm">
                <p className="whitespace-pre-wrap">{draft.body}{draft.files.length > 0 && ` (${draft.files.length} photo${draft.files.length > 1 ? "s" : ""})`}</p>
                {draft.error ? (
                  <Notice tone="red" title="Message not sent">
                    {draft.error}
                    <span className="mt-2 flex gap-2">
                      <button type="button" className={button.secondary} onClick={() => send(draft)} disabled={sending}>Retry</button>
                      <button type="button" className={button.secondary} onClick={() => setDraft(null)}>Discard</button>
                    </span>
                  </Notice>
                ) : <p className="text-xs text-ink/50">Sending…</p>}
              </div>
            )}
            <div ref={bottom} />
          </div>

          {typing ? (
            <Notice>The assistant is replying<span className="animate-pulse" aria-hidden>…</span></Notice>
          ) : status && <Notice>{status}</Notice>}

          <form onSubmit={submit} className="space-y-2">
            <textarea ref={box} value={text} rows={2} maxLength={8000} aria-label="Message" placeholder="Describe what's happening… (Shift+Return for a new line)"
              className={`${inputClass} resize-none`}
              onChange={(e) => { setText(e.target.value); e.target.style.height = "auto"; e.target.style.height = `${Math.min(e.target.scrollHeight, 200)}px`; }}
              onKeyDown={(e) => {
                // Return sends, Shift+Return adds a line; don't send mid-composition (IME).
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
              }} />
            {previews.length > 0 && (
              <ul className="flex flex-wrap gap-2">
                {previews.map((src, i) => (
                  <li key={src} className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={src} alt={`Selected photo ${i + 1}`} className="h-16 w-16 rounded-lg object-cover" />
                    <button type="button" aria-label={`Remove photo ${i + 1}`}
                      onClick={() => setFiles(files.filter((_, j) => j !== i))}
                      className="absolute -right-1.5 -top-1.5 h-5 w-5 rounded-full bg-ink text-xs leading-5 text-white">×</button>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex items-center justify-between gap-2">
              <input ref={fileInput} type="file" accept="image/*" multiple hidden aria-label="Add photos"
                onChange={(e) => { setFiles([...files, ...(e.target.files ?? [])].slice(0, 6)); e.target.value = ""; }} />
              <button type="button" className={button.secondary} disabled={files.length >= 6} onClick={() => fileInput.current?.click()}>Add photos</button>
              <button disabled={!canSend} className={button.primary}>{sending ? "Sending…" : "Send"}</button>
            </div>
          </form>
        </section>
      </div>
    </Page>
  );
}
