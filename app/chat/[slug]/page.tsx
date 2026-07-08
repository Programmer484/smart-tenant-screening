"use client";

import { useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { ConfirmDialog } from "@/app/components/ConfirmDialog";
import type { PropertyRecord, PropertyLinks, AiInstructions, PropertyVariable } from "@/lib/property";
import { resolveAiInstructions, DEFAULT_LINKS } from "@/lib/property";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import { validatePublishableProperty } from "@/lib/property-validation";

type Role = "assistant" | "user";
type Extraction = { fieldId: string; value: string };
type Message = { id: string; role: Role; text: string; extracted?: Extraction[]; streaming?: boolean };

// Field kinds that get the tap-to-answer carousel (mirrors both chat paths).
const CAROUSEL_KINDS = ["number", "date", "enum", "boolean"];
type ApiMessage = { role: "user" | "assistant"; content: string };

type ChatConfig = {
  id: string;
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
  variables: PropertyVariable[];
};

function generateId() {
  return Math.random().toString(36).slice(2, 9);
}

function ExtractionLog({ extracted }: { extracted: Extraction[] }) {
  const [open, setOpen] = useState(false);
  if (!extracted.length) return null;
  return (
    <div className="mt-1 ml-1">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 text-[10px] text-[#1a2e2a]/35 hover:text-[#1a2e2a]/60"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className={`transition-transform ${open ? "rotate-90" : ""}`}>
          <path d="M3 2l4 3-4 3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {extracted.length} field{extracted.length > 1 ? "s" : ""} extracted
      </button>
      {open && (
        <pre className="mt-1.5 rounded-lg border border-black/8 bg-black/[0.03] px-3 py-2 font-mono text-[10px] leading-relaxed text-[#1a2e2a]/60">
          {JSON.stringify(extracted, null, 2)}
        </pre>
      )}
    </div>
  );
}

export default function ChatPage() {
  const { slug } = useParams<{ slug: string }>();
  const supabase = createClient();

  const [config, setConfig] = useState<ChatConfig | null>(null);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pageReady, setPageReady] = useState(false);
  const [debugInfo, setDebugInfo] = useState<Record<string, unknown> | null>(null);

  const [pendingFields, setPendingFields] = useState<LandlordField[]>([]);
  const [carouselIndex, setCarouselIndex] = useState(0);
  const [carouselDrafts, setCarouselDrafts] = useState<Record<string, string>>({});

  const [showDebug] = useState(() =>
    typeof window !== "undefined" &&
    new URLSearchParams(window.location.search).get("debug") === "1"
  );
  const [tenantName] = useState(() =>
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).get("name")
      : null
  );

  const [restartDialogOpen, setRestartDialogOpen] = useState(false);

  // Lifecycle state (server-authoritative via session DB)
  const [rejected, setRejected] = useState(false);
  const [completed, setCompleted] = useState(false);
  const [isQualified, setIsQualified] = useState(false);

  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const inputDisabled = rejected || completed;

  function cookieName(pid: string) {
    return `st_session_${pid}`;
  }

  function getCookie(name: string): string | null {
    const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1] ?? "") : null;
  }

  function setCookie(name: string, value: string) {
    const maxAgeDays = 7;
    const maxAge = maxAgeDays * 24 * 60 * 60;
    document.cookie = `${name}=${encodeURIComponent(value)}; Max-Age=${maxAge}; Path=/; SameSite=Lax`;
  }

  function buildChatPayload(
    cfg: ChatConfig,
    currentAnswers: Record<string, string>,
    apiMessages: ApiMessage[],
    sid: string,
    skipExtraction?: boolean,
    stream?: boolean,
  ) {
    return {
      answers: currentAnswers,
      messages: apiMessages,
      sessionId: sid,
      propertyId: cfg.id,
      skipExtraction,
      stream,
    };
  }

  async function fetchGreeting(cfg: ChatConfig, sid: string, initialAnswers: Record<string, string>) {
    try {
      const { greetingWithName, greetingWithoutName } = cfg.aiInstructions;
      let prompt: string;
      if (tenantName) {
        const instruction = greetingWithName
          ? greetingWithName.replace(/\{name\}/gi, tenantName)
          : `greet them by name and ask the next screening question`;
        prompt = `(new conversation — the applicant's name is ${tenantName}. ${instruction})`;
      } else {
        const instruction = greetingWithoutName || `very concisely introduce yourself and ask the first screening question`;
        prompt = `(new conversation — ${instruction})`;
      }

      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Greeting runs no extraction — the synthetic "(new conversation …)" prompt
        // has nothing to extract, so skip the pointless Haiku call.
        body: JSON.stringify(buildChatPayload(cfg, initialAnswers, [{ role: "user", content: prompt }], sid, true)),
      });
      if (res.ok) {
        const data = (await res.json()) as { reply?: string; extracted?: Extraction[]; sessionStatus?: string; pendingFields?: LandlordField[] };
        setMessages([{ id: generateId(), role: "assistant", text: data.reply ?? "Welcome! How can I help you today?", extracted: data.extracted }]);
        const applicableFields = (data.pendingFields ?? []).filter((f) => ["number", "date", "enum", "boolean"].includes(f.value_kind));
        setPendingFields(applicableFields);
        setCarouselIndex(0);
        setCarouselDrafts({});
      } else {
        setMessages([{ id: generateId(), role: "assistant", text: `Welcome! I'm here to help with your application for ${cfg.title}.` }]);
      }
    } catch {
      setMessages([{ id: generateId(), role: "assistant", text: `Welcome! I'm here to help with your application for ${cfg.title}.` }]);
    }
  }

  useEffect(() => {
    async function load() {
      let isPreview = typeof window !== "undefined" && new URLSearchParams(window.location.search).get("preview") === "1";
      let cfg: ChatConfig | null = null;
      let pId = "";

      if (isPreview) {
        // Fetch as owner to see drafts
        const propRes = await supabase.from("properties").select("*").eq("slug", slug).single();
        if (propRes.data) {
          const p = propRes.data as PropertyRecord;
          const { data: { user } } = await supabase.auth.getUser();
          if (user && user.id === p.user_id) {
            cfg = {
              id: p.id,
              title: p.title,
              description: p.description,
              fields: (p.fields as LandlordField[]) ?? [],
              questions: (p.questions as Question[]) ?? [],
              links: { ...DEFAULT_LINKS, ...(p.links as Partial<PropertyLinks>) },
              aiInstructions: resolveAiInstructions(p.ai_instructions),
              variables: (p.variables as PropertyVariable[]) ?? [],
            };
            pId = p.id;
          } else {
            isPreview = false;
          }
        } else {
          isPreview = false;
        }
      }

      if (!isPreview) {
        const res = await fetch(`/api/property/public?slug=${encodeURIComponent(slug)}`);
        if (!res.ok) {
          setMessages([{
            id: "init", role: "assistant",
            text: res.status === 403 ? "This listing is not accepting applications yet." : "This listing could not be found.",
          }]);
          setPageReady(true);
          return;
        }
        cfg = await res.json() as ChatConfig;
        pId = cfg.id;
      }

      if (!cfg) {
        setMessages([{ id: "init", role: "assistant", text: "This listing could not be found." }]);
        setPageReady(true);
        return;
      }

      setConfig(cfg);

      const cn = cookieName(pId);
      const existing = getCookie(cn);
      const sid = existing && existing.length > 10 ? existing : crypto.randomUUID();
      if (!existing) setCookie(cn, sid);
      setSessionId(sid);

      const initialAnswers: Record<string, string> = {};
      if (tenantName) {
        const nameField = cfg.fields.find(f => f.id.toLowerCase().includes("name") || f.label.toLowerCase().includes("name"));
        if (nameField) {
          initialAnswers[nameField.id] = tenantName;
        }
      }

      try {
        const res = await fetch(`/api/session?propertyId=${encodeURIComponent(pId)}`);
        if (res.ok) {
          const data = (await res.json()) as {
            answers?: Record<string, string>;
            messages?: { role: "user" | "assistant"; content: string }[];
            status?: string;
          };

          const mergedAnswers = { ...initialAnswers, ...(data.answers ?? {}) };
          setAnswers(mergedAnswers);
          
          setMessages((data.messages ?? [])
            .filter((m) => !(m.role === "user" && m.content.startsWith("(new conversation")))
            .map((m) => ({
              id: generateId(),
              role: m.role,
              text: m.content,
            })));

          if (data.status === "rejected") setRejected(true);
          if (data.status === "qualified" || data.status === "completed") {
            setIsQualified(true);
          }
          if (data.status === "completed") {
            setCompleted(true);
          }
          if (!data.messages?.length) {
            await fetchGreeting(cfg, sid, mergedAnswers);
          }
        } else {
          setAnswers(initialAnswers);
          await fetchGreeting(cfg, sid, initialAnswers);
        }
      } catch {
        setAnswers(initialAnswers);
        await fetchGreeting(cfg, sid, initialAnswers);
      }
      setPageReady(true);
    }
    void load();
  }, [slug]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  // Close overflow menu on outside click
  useEffect(() => {
    function handleClick(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    }
    if (menuOpen) document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [menuOpen]);

  function handleCarouselSelect(fieldId: string, value: string) {
    const nextDrafts = { ...carouselDrafts, [fieldId]: value };
    setCarouselDrafts(nextDrafts);
    
    if (carouselIndex < pendingFields.length - 1) {
      setCarouselIndex(carouselIndex + 1);
    } else {
      const newAnswers = { ...answers, ...nextDrafts };
      setAnswers(newAnswers);
      
      const text = pendingFields.map((f) => {
        const val = nextDrafts[f.id];
        return `${val}`;
      }).join(", ");
      
      setPendingFields([]);
      void send(text, true, newAnswers);
    }
  }

  async function send(textOverride?: string, skipExtractionOverride?: boolean, answersOverride?: Record<string, string>) {
    const text = textOverride ?? input.trim();
    if (!text || sending || !config || inputDisabled || !sessionId) return;

    const userMsg: Message = { id: generateId(), role: "user", text };
    const nextMessages = [...messages, userMsg];
    setMessages(nextMessages);
    if (!textOverride) setInput("");
    setSending(true);

    const apiHistory: ApiMessage[] = nextMessages.map((m) => ({
      role: m.role,
      content: m.text,
    }));

    // Shape returned by both the "done" NDJSON line and the JSON fallback.
    type ChatResult = {
      reply?: string;
      extracted?: Extraction[];
      sessionStatus?: string;
      debugInfo?: Record<string, unknown>;
      pendingFields?: LandlordField[];
    };

    // Apply the terminal state (extractions, carousel, lifecycle) — identical
    // between the streaming and non-streaming paths.
    const applyResult = (data: ChatResult) => {
      const extracted = data.extracted ?? [];
      const status = data.sessionStatus ?? "in_progress";

      if (data.debugInfo) setDebugInfo(data.debugInfo);

      const applicableFields = (data.pendingFields ?? []).filter((f) => CAROUSEL_KINDS.includes(f.value_kind));
      setPendingFields(applicableFields);
      setCarouselIndex(0);
      setCarouselDrafts({});

      if (extracted.length) {
        setAnswers((prev) => {
          const next = { ...prev };
          for (const { fieldId, value } of extracted) {
            if (config.fields.some((f) => f.id === fieldId)) next[fieldId] = value;
          }
          return next;
        });
      }

      if (status === "rejected") {
        setRejected(true);
      } else if (status === "qualified") {
        setIsQualified(true);
      } else if (status === "completed") {
        setIsQualified(true);
        setCompleted(true);
      }
    };

    let streamMsgId: string | null = null;
    try {
      const currentAnswers = answersOverride ?? answers;
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildChatPayload(config, currentAnswers, apiHistory, sessionId, skipExtractionOverride, true)),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        const errMsg = (errData as { error?: string } | null)?.error ?? "Something went wrong.";
        setMessages((prev) => [
          ...prev,
          { id: generateId(), role: "assistant", text: errMsg },
        ]);
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";

      // Streaming path: NDJSON. Render an assistant bubble that grows with each
      // "delta" line, then finalize from the single terminal "done" line.
      if (contentType.includes("application/x-ndjson") && res.body) {
        setStreaming(true);
        const assistantId = generateId();
        streamMsgId = assistantId;
        setMessages((prev) => [...prev, { id: assistantId, role: "assistant", text: "", streaming: true }]);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let doneData: ChatResult | null = null;

        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          const evt = JSON.parse(trimmed) as { type: string; text?: string; error?: string } & ChatResult;
          if (evt.type === "delta") {
            const t = evt.text ?? "";
            setMessages((prev) => prev.map((m) => (m.id === assistantId ? { ...m, text: m.text + t } : m)));
          } else if (evt.type === "done") {
            doneData = evt;
          } else if (evt.type === "error") {
            throw new Error(evt.error || "stream error");
          }
        };

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx: number;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            processLine(line);
          }
        }
        if (buf.trim()) processLine(buf);

        if (!doneData) throw new Error("stream ended without a done line");
        const done: ChatResult = doneData;
        const finalReply = done.reply ?? "Something went wrong.";
        const finalExtracted = done.extracted ?? [];
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? { ...m, text: finalReply, extracted: finalExtracted, streaming: false } : m)),
        );
        applyResult(done);
      } else {
        // Fallback: server returned JSON (streaming disabled). Parse as before.
        const data = (await res.json()) as ChatResult;
        const reply = data.reply ?? "Something went wrong.";
        const extracted = data.extracted ?? [];
        setMessages((prev) => [
          ...prev,
          { id: generateId(), role: "assistant", text: reply, extracted },
        ]);
        applyResult(data);
      }
    } catch {
      // Stream errored before "done" (or a network failure) — drop any partial
      // streaming bubble and show the standard network-error message.
      setMessages((prev) => [
        ...prev.filter((m) => m.id !== streamMsgId),
        { id: generateId(), role: "assistant", text: "Network error — please try again." },
      ]);
    } finally {
      setStreaming(false);
      setSending(false);
      inputRef.current?.focus();
    }
  }

  async function restart() {
    if (!config) { window.location.reload(); return; }
    setRestartDialogOpen(false);

    if (sessionId) {
      try {
        await fetch(`/api/session?sessionId=${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      } catch { /* best-effort */ }
    }

    const cn = cookieName(config.id);
    const newSid = crypto.randomUUID();
    setCookie(cn, newSid);
    setSessionId(newSid);

    const initialAnswers: Record<string, string> = {};
    if (tenantName) {
      const nameField = config.fields.find(f => f.id.toLowerCase().includes("name") || f.label.toLowerCase().includes("name"));
      if (nameField) {
        initialAnswers[nameField.id] = tenantName;
      }
    }

    setMessages([]);
    setAnswers(initialAnswers);
    setRejected(false);
    setCompleted(false);
    setIsQualified(false);
    setInput("");

    await fetchGreeting(config, newSid, initialAnswers);
  }

  const answeredCount = Object.keys(answers).length;
  const totalFields = config?.fields.length ?? 0;
  const hasLinks = config?.links.videoUrl || config?.links.bookingUrl;

  // Loading splash while config loads
  if (!pageReady) {
    return (
      <div className="flex h-[100dvh] flex-col items-center justify-center" style={{ background: "#f0ede6" }}>
        <div className="flex h-12 w-12 items-center justify-center rounded-xl bg-teal-800/10 text-teal-800">
          <svg width="24" height="24" viewBox="0 0 18 18" fill="none" aria-hidden>
            <rect x="2" y="7" width="14" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5 7V5a4 4 0 0 1 8 0v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <rect x="7" y="11" width="4" height="3" rx="0.75" fill="currentColor" />
          </svg>
        </div>
        <p className="mt-3 text-sm text-[#1a2e2a]/50">Loading your application&hellip;</p>
        <span className="mt-2 flex gap-1">
          {[0, 1, 2].map((i) => (
            <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#1a2e2a]/25"
              style={{ animationDelay: `${i * 150}ms` }} />
          ))}
        </span>
      </div>
    );
  }

  return (
    <div className="flex h-[100dvh] flex-col" style={{ background: "#f0ede6" }}>
      {/* Header */}
      <header className="flex items-center gap-3 border-b border-black/8 bg-[#f0ede6] px-4 py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-teal-800/10 text-teal-800">
          <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
            <rect x="2" y="7" width="14" height="10" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
            <path d="M5 7V5a4 4 0 0 1 8 0v2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            <rect x="7" y="11" width="4" height="3" rx="0.75" fill="currentColor" />
          </svg>
        </div>
        <div className="flex items-center min-w-0 flex-1 gap-2">
          <h1 className="truncate text-sm font-semibold text-[#1a2e2a]">
            {config?.title || "Rental Application"}
          </h1>
          {isQualified && (
            <span className="rounded-full border border-teal-200 bg-teal-100 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-teal-800">
              Qualified
            </span>
          )}
        </div>
        {/* Overflow menu */}
        <div ref={menuRef} className="relative">
          <button
            type="button"
            onClick={() => setMenuOpen((o) => !o)}
            aria-label="Menu"
            className="flex h-10 w-10 items-center justify-center rounded-lg text-[#1a2e2a]/40 transition-colors hover:bg-black/5 hover:text-[#1a2e2a]/70"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <circle cx="8" cy="3" r="1.5" />
              <circle cx="8" cy="8" r="1.5" />
              <circle cx="8" cy="13" r="1.5" />
            </svg>
          </button>
          {menuOpen && (
            <div className="absolute right-0 top-full z-20 mt-1 min-w-[160px] rounded-xl border border-black/8 bg-white py-1 shadow-lg">
              <button
                type="button"
                onClick={() => { setMenuOpen(false); setRestartDialogOpen(true); }}
                className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-[#1a2e2a]/70 transition-colors hover:bg-black/[0.03]"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
                  <path d="M1.5 7a5.5 5.5 0 1 1 1.02 3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                  <path d="M1.5 3.5V7H5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                Start over
              </button>
              {showDebug && (
                <button
                  type="button"
                  onClick={() => { setMenuOpen(false); setDebugOpen((o) => !o); }}
                  className="flex w-full items-center gap-2 px-4 py-2.5 text-left text-sm text-[#1a2e2a]/70 transition-colors hover:bg-black/[0.03]"
                >
                  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
                    <rect x="1" y="1" width="12" height="12" rx="2" stroke="currentColor" strokeWidth="1.3" />
                    <path d="M4 5h6M4 7.5h4M4 10h5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                  </svg>
                  {debugOpen ? "Hide debug" : "Show debug"}
                </button>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Progress bar */}
      {totalFields > 0 && (
        <div className="h-1 bg-black/5">
          <div
            className="h-full bg-teal-600 transition-all duration-500"
            style={{ width: `${(answeredCount / totalFields) * 100}%` }}
          />
        </div>
      )}

      {/* Debug panel (only with ?debug=1) */}
      {showDebug && debugOpen && (
        <div className="border-b border-black/8 bg-black/[0.03] px-4 py-4 space-y-4">
          <div>
            <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#1a2e2a]/40">Answers state</p>
            {Object.keys(answers).length === 0 ? (
              <p className="font-mono text-[11px] text-[#1a2e2a]/40">No answers yet.</p>
            ) : (
              <pre className="font-mono text-[11px] leading-relaxed text-[#1a2e2a]/70 whitespace-pre-wrap break-words">
                {JSON.stringify(
                  Object.fromEntries(
                    Object.entries(answers).map(([id, val]) => {
                      const label = config?.fields.find((f) => f.id === id)?.label ?? id;
                      return [label, val];
                    })
                  ),
                  null, 2
                )}
              </pre>
            )}
          </div>
          {!!debugInfo && (
            <div>
              <p className="mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#1a2e2a]/40">Rule Engine & DB state</p>
              <pre className="font-mono text-[11px] leading-relaxed text-red-800/80 bg-red-100/50 p-2 rounded whitespace-pre-wrap break-words">
                {JSON.stringify(debugInfo, null, 2) ?? ""}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Messages */}
      <main className="flex flex-1 flex-col items-center overflow-y-auto px-4 py-4 sm:py-8">
        <div className="flex w-full max-w-xl flex-col gap-3">
          {messages.map((msg) => (
            <div key={msg.id} className="flex flex-col">
              <div className={`flex ${msg.role === "user" ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-sm ${msg.role === "assistant" ? "rounded-tl-sm bg-white text-[#1a2e2a]" : "rounded-tr-sm bg-teal-800 text-white"
                  }`}>
                  {msg.text.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
                    part.startsWith("**") && part.endsWith("**")
                      ? <strong key={i}>{part.slice(2, -2)}</strong>
                      : part
                  )}
                  {msg.streaming && (
                    <span className="ml-0.5 inline-block h-3.5 w-[2px] translate-y-0.5 animate-pulse rounded-full bg-current align-baseline" aria-hidden />
                  )}
                </div>
              </div>
              {showDebug && msg.role === "assistant" && msg.extracted && (
                <ExtractionLog extracted={msg.extracted} />
              )}
            </div>
          ))}

          {sending && !streaming && (
            <div className="flex justify-start">
              <div className="rounded-2xl rounded-tl-sm bg-white px-4 py-3 shadow-sm">
                <span className="flex gap-1">
                  {[0, 1, 2].map((i) => (
                    <span key={i} className="h-1.5 w-1.5 animate-bounce rounded-full bg-[#1a2e2a]/30"
                      style={{ animationDelay: `${i * 150}ms` }} />
                  ))}
                </span>
              </div>
            </div>
          )}

          {pendingFields.length > 0 && !sending && (() => {
            const field = pendingFields[carouselIndex];
            if (!field) return null;
            return (
              <div className="flex w-full max-w-sm flex-col overflow-hidden rounded-2xl border border-teal-200 bg-teal-50/40 shadow-sm mt-2 mb-2 animate-in fade-in slide-in-from-bottom-2 duration-300">
                <div className="flex items-center justify-between border-b border-teal-100 bg-teal-100/40 px-3 py-2">
                  <button
                    type="button"
                    disabled={carouselIndex === 0}
                    onClick={() => setCarouselIndex(carouselIndex - 1)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-teal-800 transition-colors hover:bg-teal-200/50 disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    ←
                  </button>
                  <span className="text-xs font-semibold text-teal-900">{field.label}</span>
                  <button
                    type="button"
                    disabled={carouselIndex === pendingFields.length - 1}
                    onClick={() => setCarouselIndex(carouselIndex + 1)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-teal-800 transition-colors hover:bg-teal-200/50 disabled:opacity-30 disabled:hover:bg-transparent"
                  >
                    →
                  </button>
                </div>
                <div className="p-4">
                  {field.value_kind === "boolean" && (
                    <div className="flex gap-2">
                      {["Yes", "No"].map(opt => (
                         <button key={opt} onClick={() => handleCarouselSelect(field.id, opt.toLowerCase() === "yes" ? "true" : "false")} className="flex-1 rounded-lg border border-teal-200 bg-white py-2.5 text-sm font-medium text-teal-800 shadow-sm transition-colors hover:bg-teal-50 hover:border-teal-300">
                           {opt}
                         </button>
                      ))}
                    </div>
                  )}
                  {field.value_kind === "enum" && (
                    <div className="flex flex-col gap-2">
                      {field.options?.map(opt => (
                        <button key={opt} onClick={() => handleCarouselSelect(field.id, opt)} className="rounded-lg border border-teal-200 bg-white py-2.5 px-4 text-left text-sm font-medium text-teal-800 shadow-sm transition-colors hover:bg-teal-50 hover:border-teal-300">
                          {opt}
                        </button>
                      ))}
                    </div>
                  )}
                  {field.value_kind === "date" && (
                    <div className="flex flex-col gap-3">
                      <input type="date" value={carouselDrafts[field.id] || ""} onChange={(e) => {
                        const val = e.target.value;
                        setCarouselDrafts({...carouselDrafts, [field.id]: val});
                        if (val) handleCarouselSelect(field.id, val);
                      }} className="w-full rounded-lg border border-teal-200 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20" />
                    </div>
                  )}
                  {field.value_kind === "number" && (
                    <div className="flex flex-col gap-3">
                      <input type="number" value={carouselDrafts[field.id] || ""} onChange={(e) => setCarouselDrafts({...carouselDrafts, [field.id]: e.target.value})} onKeyDown={(e) => { if (e.key === "Enter" && carouselDrafts[field.id]) handleCarouselSelect(field.id, carouselDrafts[field.id]) }} placeholder="Enter number..." className="w-full rounded-lg border border-teal-200 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] focus:border-teal-500 focus:outline-none focus:ring-2 focus:ring-teal-500/20" />
                      <button onClick={() => handleCarouselSelect(field.id, carouselDrafts[field.id] || "")} disabled={!carouselDrafts[field.id]} className="w-full rounded-lg bg-teal-700 py-2.5 text-sm font-medium text-white shadow-sm transition-colors hover:bg-teal-800 disabled:opacity-50">
                        Confirm
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })()}

          <div ref={bottomRef} />
        </div>
      </main>

      {/* Footer */}
      <footer
        className="border-t border-black/8 bg-[#f0ede6] px-4 pt-4"
        style={{ paddingBottom: "max(1rem, env(safe-area-inset-bottom))" }}
      >
        {completed ? (
          <div className="mx-auto w-full max-w-xl space-y-3">
            <div className="flex flex-col gap-1.5 rounded-xl border border-teal-200 bg-teal-50 px-4 py-3">
              <div className="flex items-center gap-3">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0 text-teal-600" aria-hidden>
                  <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.4" />
                  <path d="M5 8.5l2 2 4-4.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <p className="text-sm font-medium text-teal-800">Your application is complete.</p>
              </div>
              <p className="pl-7 text-xs text-teal-700/80">
                You have reached the limit for follow-up questions. We&apos;ll be in touch!
              </p>
            </div>
            {hasLinks && (
              <div className="flex flex-wrap gap-2">
                {config?.links.videoUrl && (
                  <a
                    href={config.links.videoUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 rounded-lg border border-teal-200 bg-white px-4 py-2.5 text-sm font-medium text-teal-800 transition-colors hover:bg-teal-50"
                  >
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
                      <rect x="1" y="2.5" width="12" height="9" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                      <path d="M5.5 5v4l3.5-2-3.5-2Z" fill="currentColor" />
                    </svg>
                    Watch the video tour
                  </a>
                )}
                {config?.links.bookingUrl && (
                  <a
                    href={config.links.bookingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-2 rounded-lg border border-teal-200 bg-white px-4 py-2.5 text-sm font-medium text-teal-800 transition-colors hover:bg-teal-50"
                  >
                    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden>
                      <rect x="1.5" y="2" width="11" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
                      <path d="M1.5 5.5h11M4.5 1v2.5M9.5 1v2.5" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
                    </svg>
                    Book a viewing
                  </a>
                )}
              </div>
            )}
          </div>
        ) : rejected ? (
          <div className="mx-auto flex w-full max-w-xl items-center gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" className="shrink-0 text-red-500" aria-hidden>
              <circle cx="8" cy="8" r="7" stroke="currentColor" strokeWidth="1.4" />
              <path d="M8 4.5v4M8 10.5v1" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
            </svg>
            <p className="text-sm text-red-700">This application has been closed. Contact the property manager for questions.</p>
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-xl items-end gap-3">
            <textarea ref={inputRef} rows={1} value={input} disabled={sending}
              onChange={(e) => {
                setInput(e.target.value);
                e.target.style.height = "auto";
                e.target.style.height = `${e.target.scrollHeight}px`;
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); }
              }}
              placeholder="Type your answer..."
              className="min-h-[44px] flex-1 resize-none overflow-hidden rounded-xl border border-black/10 bg-white px-4 py-3 text-sm text-[#1a2e2a] placeholder:text-[#1a2e2a]/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20 disabled:opacity-60"
            />
            <button type="button" onClick={() => void send()} disabled={!input.trim() || sending}
              aria-label="Send"
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-teal-700 text-white shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40">
              <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
                <path d="M15.5 9 3 3l2.5 6L3 15l12.5-6Z" fill="currentColor" />
              </svg>
            </button>
          </div>
        )}
      </footer>
      <ConfirmDialog
        open={restartDialogOpen}
        title="Start over?"
        description="This will erase your current application and begin a new screening."
        confirmLabel="Start over"
        destructive
        onConfirm={() => void restart()}
        onCancel={() => setRestartDialogOpen(false)}
      />
    </div>
  );
}
