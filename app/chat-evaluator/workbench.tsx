"use client";

import { useEffect, useState } from "react";
import FlowEditor from "@/app/components/FlowEditor";
import { ChatBubble, ExtractionLog } from "@/app/components/ChatBubble";
import { chatListing, chatScenarios, type ChatRun } from "@/lib/testing/chat-scenarios";

type Entry = { run?: ChatRun; error?: string; running?: boolean };
const button = "rounded-lg border border-teal-700 px-4 py-2 text-sm font-medium text-teal-800 hover:bg-teal-50 disabled:opacity-50";
const primary = "rounded-lg bg-teal-800 px-4 py-2 text-sm font-medium text-white hover:bg-teal-900 disabled:opacity-50";
const storageKey = "chat-eval-v1";

async function runScenario(id: string): Promise<ChatRun> {
  const response = await fetch("/api/testing/run-chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scenario: id }) });
  if (response.redirected || response.status === 401) throw new Error("Sign in to run the chat evaluation.");
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed. Try again.");
  return data;
}


export function ChatEvaluator() {
  const [id, setId] = useState(chatScenarios[0].id);
  const [tab, setTab] = useState<"Chat" | "Question flow">("Chat");
  const [entries, setEntries] = useState<Record<string, Entry>>({});
  const [ready, setReady] = useState(false);
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
      // sessionStorage only exists after hydration, so restoring it has to happen in an effect.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      if (saved && typeof saved === "object") setEntries(saved);
    } catch { /* Runs stay in memory. */ }
    setReady(true);
  }, []);
  useEffect(() => {
    if (!ready) return;
    const settled = Object.fromEntries(Object.entries(entries).filter(([, e]) => !e.running));
    try { sessionStorage.setItem(storageKey, JSON.stringify(settled)); } catch { /* In-memory run. */ }
  }, [ready, entries]);

  const set = (key: string, entry: Entry) => setEntries((old) => ({ ...old, [key]: entry }));
  async function run(key: string) {
    set(key, { running: true });
    try { set(key, { run: await runScenario(key) }); }
    catch (err) { set(key, { error: err instanceof Error ? err.message : "Request failed." }); }
  }
  async function runAll() {
    const queue = chatScenarios.map((s) => s.id);
    // ponytail: fixed pool of 6 to stay under API rate limits; raise if the account tier allows.
    await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await run(queue.shift()!); }));
  }

  const index = chatScenarios.findIndex((s) => s.id === id);
  const scenario = chatScenarios[index];
  const entry = entries[id];
  const done = chatScenarios.filter((s) => entries[s.id]?.run).length;
  const running = chatScenarios.filter((s) => entries[s.id]?.running).length;
  const failed = chatScenarios.filter((s) => entries[s.id]?.error);
  const mark = (sid: string) => { const e = entries[sid]; return e?.running ? "…" : e?.error ? "!" : e?.run ? "●" : "○"; };

  return <main className="w-full px-4 py-8 sm:px-6 xl:px-8">
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div><h1 className="text-3xl font-semibold tracking-tight">Tenant chat evaluator</h1>
        <p className="mt-2 text-sm text-gray-600">Replay scripted applicant replies through the real chatbot and review what it recorded and when it asked to clarify.</p></div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-sm font-medium">Scenario
          <select className="max-w-full rounded-lg border border-gray-300 bg-white p-2" value={id} onChange={(e) => setId(e.target.value)}>
            {chatScenarios.map((s) => <option key={s.id} value={s.id}>{mark(s.id)} {s.category} · {s.name}</option>)}
          </select></label>
        <button className={primary} disabled={!ready || running > 0} onClick={() => void runAll()}>
          {running ? `Running ${running}…` : `Run all ${chatScenarios.length}`}</button>
      </div>
    </header>
    {(done > 0 || failed.length > 0) && <p className="mb-4 text-sm text-gray-700" aria-live="polite">
      {done}/{chatScenarios.length} replayed
      {failed.length > 0 && <> · errors: {failed.map((s, i) =>
        <span key={s.id}>{i ? ", " : ""}<button className="text-teal-800 underline" onClick={() => setId(s.id)}>{s.name}</button></span>)}</>}
    </p>}

    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
      <section className="min-w-0">
        <div className="overflow-hidden rounded-xl border border-black/10 bg-white">
          <nav aria-label="Evaluator view" className="flex flex-wrap border-b border-black/10 px-3">
            {(["Chat", "Question flow"] as const).map((item) =>
              <button type="button" key={item} aria-pressed={tab === item} onClick={() => setTab(item)}
                className={`border-b-2 px-3 py-3 text-sm font-medium ${tab === item ? "border-teal-700 text-teal-700" : "border-transparent text-foreground/60 hover:text-foreground"}`}>
                {item}
              </button>)}
          </nav>
          <div className="h-[70dvh] lg:h-[clamp(28rem,70dvh,64rem)]">
            {tab === "Chat" ? <ChatReplay key={id} scenario={scenario} entry={entry} />
              : <div className="h-full overflow-auto p-4 sm:p-6"><FlowEditor readOnly fields={chatListing.fields} questions={chatListing.questions}
                customVariables={chatListing.variables} aiInstructions={chatListing.aiInstructions} /></div>}
          </div>
        </div>
      </section>

      <aside className="space-y-5 rounded-xl border border-gray-200 bg-white p-5">
        <div><p className="text-sm font-medium text-teal-800">Scenario {index + 1} of {chatScenarios.length} · {scenario.category}</p>
          <h2 className="mt-2 text-lg font-semibold">{scenario.name}</h2>
          <p className="mt-2 text-sm leading-relaxed text-gray-700">{scenario.why}</p></div>
        <section><h3 className="mb-2 font-semibold">Expected behavior</h3>
          <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed">
            {scenario.requirements.map((r) => <li key={r}>{r}</li>)}
          </ul>
        </section>
        <div className="flex flex-wrap gap-2">
          <button className={primary} disabled={!ready || !!entry?.running} onClick={() => void run(id)}>
            {entry?.running ? "Running…" : entry?.run ? "Run again" : "Run scenario"}</button>
          <button className={button} disabled={index === 0} onClick={() => setId(chatScenarios[index - 1].id)}>Previous</button>
          <button className={button} disabled={index === chatScenarios.length - 1} onClick={() => setId(chatScenarios[index + 1].id)}>Next</button>
        </div>
        {entry?.error && <p role="alert" className="text-sm text-red-700">{entry.error} {entry.error.startsWith("Sign in") &&
          <a className="underline" href="/login?next=/chat-evaluator">Sign in</a>}</p>}
        <section className="border-t pt-4"><h3 className="mb-2 font-semibold">{entry?.run ? "Answers after the chat" : "Starting answers"}</h3>
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
            {chatListing.fields.map((f) => {
              const value = (entry?.run?.answers ?? scenario.answers ?? {})[f.id];
              const changed = entry?.run && value !== scenario.answers?.[f.id];
              return <div key={f.id} className="contents">
                <dt className="font-mono text-xs leading-5 text-gray-600">{f.id}</dt>
                <dd className={value === undefined ? "text-gray-400" : changed ? "font-semibold text-teal-800" : ""}>{value ?? "—"}</dd>
              </div>;
            })}
          </dl>
          {entry?.run && <p className="mt-2 text-xs text-gray-500">Bold values were captured during this chat.</p>}
        </section>
      </aside>
    </div>
  </main>;
}

/** Read-only copy of the tenant chat page (app/chat/[slug]) showing one scenario's transcript. */
function ChatReplay({ scenario, entry }: { scenario: (typeof chatScenarios)[number]; entry?: Entry }) {
  const run = entry?.run;
  const answers = run?.answers ?? scenario.answers ?? {};
  const unsent = scenario.say.slice(run?.turns.length ?? 0);
  return <div className="flex h-full flex-col" style={{ background: "#f0ede6" }}>
    <header className="flex items-center gap-3 border-b border-black/8 bg-[#f0ede6] px-4 py-3">
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-teal-800/10 text-teal-800">
        <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
          <rect x="2" y="7" width="14" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
          <path d="M5 7V5a4 4 0 0 1 8 0v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          <rect x="7" y="11" width="4" height="3" rx="0.75" fill="currentColor" />
        </svg>
      </div>
      <h2 className="min-w-0 flex-1 truncate text-sm font-semibold text-[#1a2e2a]">{chatListing.title}</h2>
      {(run?.status === "qualified" || run?.status === "completed") &&
        <span className="rounded-full border border-teal-200 bg-teal-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-teal-800">Qualified</span>}
      <span className="rounded-full border border-black/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#1a2e2a]/50">Read-only</span>
    </header>
    <div className="h-1 bg-black/5">
      <div className="h-full bg-teal-600 transition-all duration-500" style={{ width: `${(Object.keys(answers).length / chatListing.fields.length) * 100}%` }} />
    </div>
    <div className="flex flex-1 flex-col items-center overflow-y-auto px-4 py-4 sm:py-8">
      <div className="flex w-full max-w-xl flex-col gap-3">
        {run ? <ChatBubble role="assistant" text={run.greeting} />
          : !entry?.running && <p className="text-center text-xs text-[#1a2e2a]/50">Run the scenario to see the chatbot&apos;s replies. Tenant messages below are scripted.</p>}
        {run?.turns.map((t, i) => <div key={i} className="flex flex-col gap-3">
          <ChatBubble role="user" text={t.tenant} />
          <div className="flex flex-col">
            <ChatBubble role="assistant" text={t.reply} />
            <ExtractionLog extracted={t.extracted} defaultOpen />
            {t.invalid.map((x) => <p key={x.fieldId} className="ml-1 mt-1 text-[10px] text-red-700/70">rejected as invalid: {x.fieldId} = “{x.attempted}”</p>)}
          </div>
        </div>)}
        {unsent.map((text, i) => <ChatBubble key={i} role="user" text={text} dim />)}
        {entry?.running && <div className="flex justify-start">
          <div className="rounded-2xl rounded-tl-sm bg-white px-4 py-3 shadow-sm">
            <span className="flex gap-1">{[0, 1, 2].map((i) =>
              <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#1a2e2a]/30" style={{ animationDelay: `${i * 150}ms` }} />)}</span>
          </div>
        </div>}
        {run && unsent.length > 0 && <p className="text-center text-xs text-[#1a2e2a]/50">The chat closed before these messages were sent.</p>}
      </div>
    </div>
    <footer className="border-t border-black/8 bg-[#f0ede6] px-4 py-4">
      {run?.status === "rejected" ? <div className="mx-auto flex w-full max-w-xl items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
        <p className="text-sm text-red-700">This application has been closed. Contact the property manager for questions.</p></div>
        : run?.status === "completed" ? <div className="mx-auto w-full max-w-xl rounded-xl border border-teal-200 bg-teal-50 px-4 py-3">
          <p className="text-sm font-medium text-teal-800">Your application is complete.</p></div>
        : <div className="mx-auto w-full max-w-xl rounded-xl border border-black/10 bg-white/60 px-4 py-3 text-sm text-[#1a2e2a]/40">
          {run ? `Chat still open (${run.status.replace("_", " ")}) — replay is read-only.` : "Replay is read-only."}</div>}
    </footer>
  </div>;
}
