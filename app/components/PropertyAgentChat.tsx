"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import TextareaAutosize from "react-textarea-autosize";
import { type Proposal } from "@/app/components/RuleProposalModal";
import type { AgentDebugTrace } from "@/lib/agent-debug";
import type { Question } from "@/lib/question";
import type { LandlordField } from "@/lib/landlord-field";
import type { AiInstructions, PropertyLinks, PropertyVariable } from "@/lib/property";

// Block shape passed to / from the agent API. Mirrors the Anthropic block union.
type Block =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

type Message = { role: "user" | "assistant"; content: string | Block[] };

// API proposal payload (uses `questions`, which maps to Proposal.proposedQuestions).
type AgentProposalPayload = {
  newFields?: Proposal["newFields"];
  fieldUpdates?: Proposal["fieldUpdates"];
  deletedFieldIds?: Proposal["deletedFieldIds"];
  questions?: Proposal["proposedQuestions"];
  deletedQuestionIds?: Proposal["deletedQuestionIds"];
  variables?: Proposal["variables"];
  deletedVariableIds?: Proposal["deletedVariableIds"];
  links?: Proposal["links"];
  aiInstructions?: Proposal["aiInstructions"];
  notesToUser?: Proposal["notesToUser"];
  acceptanceChecks?: Proposal["acceptanceChecks"];
};

// NDJSON events streamed from /api/property-agent.
type AgentStreamEvent =
  | { type: "phase"; phase: string }
  | { type: "done"; reply?: string; newMessages?: Message[]; proposal?: AgentProposalPayload | null; agentMemory?: string; debug?: AgentDebugTrace }
  | { type: "error"; error?: string; status?: number; debug?: AgentDebugTrace };

type Property = {
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
  agentMemory: string;
};

type Props = {
  propertyId: string;
  property: Property;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Pending proposal, lifted to the page so it can be reviewed in a modal. */
  pendingProposal: Proposal | null;
  onPendingProposalChange: (proposal: Proposal | null) => void;
  /** Re-open the proposal review modal for the current pending proposal. */
  onReviewProposal: () => void;
  /** Latest turn's debug trace, surfaced in the property Debug tab. */
  onDebugTrace: (trace: AgentDebugTrace) => void;
  onMemoryChange: (next: string) => void;
  onAiInstructionsChange: (next: AiInstructions) => void;
};

function getDisplayText(content: string | Block[]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is Extract<Block, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

function hasVisibleText(m: Message): boolean {
  return getDisplayText(m.content).length > 0;
}

const MD_COMPONENTS = {
  p: (props: React.HTMLAttributes<HTMLParagraphElement>) => (
    <p {...props} className="mb-2 last:mb-0" />
  ),
  ul: (props: React.HTMLAttributes<HTMLUListElement>) => (
    <ul {...props} className="mb-2 list-disc pl-5 last:mb-0 space-y-0.5" />
  ),
  ol: (props: React.HTMLAttributes<HTMLOListElement>) => (
    <ol {...props} className="mb-2 list-decimal pl-5 last:mb-0 space-y-0.5" />
  ),
  li: (props: React.HTMLAttributes<HTMLLIElement>) => <li {...props} className="leading-snug" />,
  strong: (props: React.HTMLAttributes<HTMLElement>) => (
    <strong {...props} className="font-semibold text-foreground" />
  ),
  em: (props: React.HTMLAttributes<HTMLElement>) => <em {...props} className="italic" />,
  code: (props: React.HTMLAttributes<HTMLElement>) => (
    <code {...props} className="rounded bg-black/5 px-1 py-0.5 font-mono text-xs text-teal-800" />
  ),
  pre: (props: React.HTMLAttributes<HTMLPreElement>) => (
    <pre {...props} className="mb-2 overflow-x-auto rounded bg-black/5 p-2 text-xs last:mb-0" />
  ),
  a: (props: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props} target="_blank" rel="noreferrer" className="text-teal-700 underline underline-offset-2 hover:text-teal-900" />
  ),
  h1: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h3 {...props} className="mb-1.5 mt-2 text-sm font-semibold text-foreground first:mt-0" />
  ),
  h2: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h3 {...props} className="mb-1.5 mt-2 text-sm font-semibold text-foreground first:mt-0" />
  ),
  h3: (props: React.HTMLAttributes<HTMLHeadingElement>) => (
    <h3 {...props} className="mb-1.5 mt-2 text-sm font-semibold text-foreground first:mt-0" />
  ),
  hr: () => <hr className="my-2 border-black/10" />,
  blockquote: (props: React.HTMLAttributes<HTMLQuoteElement>) => (
    <blockquote {...props} className="mb-2 border-l-2 border-foreground/15 pl-2 italic text-foreground/65 last:mb-0" />
  ),
};

export default function PropertyAgentChat({ propertyId, property, open, onOpenChange, pendingProposal, onPendingProposalChange, onReviewProposal, onDebugTrace, onMemoryChange, onAiInstructionsChange }: Props) {
  const [view, setView] = useState<"chat" | "settings">("chat");
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadingText, setLoadingText] = useState("Thinking…");

  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);

  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // True once the server signals it has entered the (slow) generation phase, so
  // the generic loading-text timer doesn't overwrite the "Generating proposal" notice.
  const generatingRef = useRef(false);

  useEffect(() => {
    if (open) bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, open, loading, pendingProposal]);

  useEffect(() => {
    if (!loading) {
      setLoadingText("Thinking…");
      return;
    }
    // Generic escalation only. The "Generating proposal" message is driven by an
    // actual phase event from the server (see send()), not a blind timer.
    const t1 = setTimeout(() => { if (!generatingRef.current) setLoadingText("Analyzing request…"); }, 2500);
    return () => clearTimeout(t1);
  }, [loading]);

  async function send() {
    const text = input.trim();
    if (!text || loading) return;
    setInput("");

    const userMessage: Message = { role: "user", content: text };
    const nextHistory = [...messages, userMessage];
    setMessages(nextHistory);
    setLoading(true);
    generatingRef.current = false;

    try {
      const res = await fetch("/api/property-agent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ propertyId, property, messages: nextHistory, pendingProposal }),
      });

      // Pre-stream failures (auth/validation) come back as plain JSON.
      if (!res.ok || !res.body) {
        const errBody = await res.json().catch(() => ({} as { error?: string }));
        toast.error(errBody.error ?? "Agent error");
        setMessages(messages);
        setInput(text);
        return;
      }

      // Read NDJSON phase events; a "generating" phase flips the loading notice,
      // and the final "done" event carries the payload.
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let data: Extract<AgentStreamEvent, { type: "done" }> | null = null;
      let streamError: string | null = null;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          let evt: AgentStreamEvent;
          try { evt = JSON.parse(line) as AgentStreamEvent; } catch { continue; }
          if (evt.type === "phase" && evt.phase === "generating") {
            generatingRef.current = true;
            setLoadingText("Generating proposal (this can take up to 20 seconds)…");
          } else if (evt.type === "done") {
            data = evt;
            if (evt.debug) onDebugTrace(evt.debug);
          } else if (evt.type === "error") {
            streamError = evt.error ?? "Agent error";
            if (evt.debug) onDebugTrace(evt.debug);
          }
        }
      }

      if (streamError || !data) {
        toast.error(streamError ?? "Agent error");
        setMessages(messages);
        setInput(text);
        return;
      }

      const newMessages: Message[] = Array.isArray(data.newMessages) ? data.newMessages : [];
      // Replace the optimistic user message with the mention-expanded version, then append agent turns.
      setMessages([...messages, userMessage, ...newMessages]);

      if (data.proposal) {
        // A new/updated proposal: store it (which reopens the review modal).
        onPendingProposalChange({
          newFields: data.proposal.newFields ?? [],
          fieldUpdates: data.proposal.fieldUpdates ?? [],
          deletedFieldIds: data.proposal.deletedFieldIds ?? [],
          proposedQuestions: data.proposal.questions ?? [],
          deletedQuestionIds: data.proposal.deletedQuestionIds ?? [],
          variables: data.proposal.variables,
          deletedVariableIds: data.proposal.deletedVariableIds ?? [],
          links: data.proposal.links,
          aiInstructions: data.proposal.aiInstructions,
          notesToUser: data.proposal.notesToUser,
          acceptanceChecks: data.proposal.acceptanceChecks,
        });
      } else if (pendingProposal) {
        // No new proposal this turn, but an unapplied draft still exists — resurface
        // the review modal so the draft never gets lost behind the chat.
        onReviewProposal();
      }
      if (typeof data.agentMemory === "string") {
        onMemoryChange(data.agentMemory);
      }
    } catch (err) {
      console.error("[property-agent]", err);
      toast.error("Something went wrong. Please try again.");
      setMessages(messages);
      setInput(text);
    } finally {
      setLoading(false);
    }
  }

  async function startRecording() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      audioChunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) audioChunksRef.current.push(e.data);
      };
      recorder.start();
      mediaRecorderRef.current = recorder;
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((s) => {
          if (s >= 299) {
            void stopRecording();
            return s;
          }
          return s + 1;
        });
      }, 1000);
    } catch {
      toast.error("Microphone access denied");
    }
  }

  async function stopRecording() {
    const recorder = mediaRecorderRef.current;
    if (!recorder) return;
    if (recordingTimerRef.current) { clearInterval(recordingTimerRef.current); recordingTimerRef.current = null; }
    setIsRecording(false);
    setIsTranscribing(true);
    await new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
      if (recorder.state !== "inactive") recorder.stop();
      else resolve();
    });
    recorder.stream.getTracks().forEach((t) => t.stop());
    mediaRecorderRef.current = null;
    const capturedSeconds = recordingSeconds;
    try {
      const blob = new Blob(audioChunksRef.current, { type: "audio/webm" });
      const form = new FormData();
      form.append("file", blob, "recording.webm");
      form.append("propertyId", propertyId);
      form.append("duration_seconds", String(capturedSeconds));
      const res = await fetch("/api/transcribe", { method: "POST", body: form });
      if (!res.ok) throw new Error("Transcription failed");
      const { text } = (await res.json()) as { text: string };
      if (text.trim()) setInput((prev) => (prev ? prev + " " + text.trim() : text.trim()));
    } catch {
      toast.error("Transcription failed — please try again");
    } finally {
      setIsTranscribing(false);
      setRecordingSeconds(0);
      audioChunksRef.current = [];
    }
  }

  const visibleMessages = messages.filter(hasVisibleText);

  return (
    <div className="fixed bottom-8 right-8 z-50">
      {open ? (
        <div className="flex h-[600px] w-[420px] flex-col overflow-hidden rounded-2xl border border-black/10 bg-white shadow-xl">
          {/* Header */}
          <div className="flex items-center justify-between border-b border-black/8 px-4 py-3">
            <div className="flex items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center rounded-full bg-teal-700 text-white">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                  <path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 17l-6.2 4.3 2.4-7.4L2 9.4h7.6L12 2z" />
                </svg>
              </div>
              <span className="text-sm font-medium text-foreground">Property assistant</span>
            </div>
            <div className="flex items-center gap-1">
              {view === "chat" && messages.length > 0 && (
                <button
                  type="button"
                  onClick={() => setMessages([])}
                  className="rounded px-1.5 py-0.5 text-[11px] text-foreground/45 hover:bg-black/5 hover:text-foreground/75"
                  aria-label="Clear chat"
                >
                  Clear
                </button>
              )}
              <button
                type="button"
                onClick={() => setView(view === "settings" ? "chat" : "settings")}
                aria-label={view === "settings" ? "Back to chat" : "Open settings"}
                title={view === "settings" ? "Back to chat" : "Agent Settings"}
                className={`rounded p-1 transition-colors ${view === "settings" ? "bg-teal-700/10 text-teal-700" : "text-foreground/40 hover:bg-black/5 hover:text-foreground"}`}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden>
                  <path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" stroke="currentColor" strokeWidth="1.6" />
                </svg>
              </button>
              <button
                type="button"
                onClick={() => onOpenChange(false)}
                className="rounded p-1 text-foreground/40 hover:bg-black/5 hover:text-foreground"
                aria-label="Close"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
                  <path d="M2 2l10 10M12 2L2 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </div>

          {/* Persistent reminder that an unapplied draft is waiting for review. */}
          {pendingProposal && (
            <button
              type="button"
              onClick={onReviewProposal}
              className="flex items-center gap-2 border-b border-teal-200 bg-teal-50 px-4 py-2 text-left text-xs font-medium text-teal-800 transition-colors hover:bg-teal-100"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                <path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 17l-6.2 4.3 2.4-7.4L2 9.4h7.6L12 2z" />
              </svg>
              You have a pending draft — review &amp; apply
              <span className="ml-auto text-teal-600">→</span>
            </button>
          )}

          {view === "settings" ? (
            <>
              <div className="flex-1 overflow-y-auto p-4 space-y-6">
                <div className="space-y-3">
                  <h4 className="text-sm font-medium text-foreground/80">Property Memory</h4>
                  <textarea
                    value={property.agentMemory}
                    onChange={(e) => onMemoryChange(e.target.value)}
                    placeholder=""
                    className="h-32 w-full resize-none rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 font-mono text-xs leading-relaxed text-foreground placeholder:text-foreground/35 focus:border-teal-700/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-700/15"
                  />
                  <div className="text-[10px] text-foreground/45 text-right">{property.agentMemory.length} chars</div>
                </div>
                
                <div className="space-y-4">
                  <h4 className="text-sm font-medium text-foreground/80">AI Capabilities</h4>
                  <div className="space-y-3">
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-semibold text-foreground/75">Q&A and Audit Effort</label>
                      <select
                        value={property.aiInstructions.auditModel ?? "normal"}
                        onChange={(e) => onAiInstructionsChange({ ...property.aiInstructions, auditModel: e.target.value as "normal" | "high" })}
                        className="rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground focus:border-teal-700/50 focus:outline-none focus:ring-2 focus:ring-teal-700/15"
                      >
                        <option value="normal">Normal</option>
                        <option value="high">High</option>
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-semibold text-foreground/75">Property Editing Effort</label>
                      <select
                        value={property.aiInstructions.generationModel ?? "normal"}
                        onChange={(e) => onAiInstructionsChange({ ...property.aiInstructions, generationModel: e.target.value as "normal" | "high" })}
                        className="rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground focus:border-teal-700/50 focus:outline-none focus:ring-2 focus:ring-teal-700/15"
                      >
                        <option value="normal">Normal</option>
                        <option value="high">High</option>
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-semibold text-foreground/75">Tenant Chat Effort</label>
                      <select
                        value={property.aiInstructions.tenantChatModel ?? "normal"}
                        onChange={(e) => onAiInstructionsChange({ ...property.aiInstructions, tenantChatModel: e.target.value as "normal" | "high" })}
                        className="rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground focus:border-teal-700/50 focus:outline-none focus:ring-2 focus:ring-teal-700/15"
                      >
                        <option value="normal">Normal</option>
                        <option value="high">High</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-end border-t border-black/8 px-4 py-2">
                <button
                  type="button"
                  onClick={() => setView("chat")}
                  className="rounded px-2 py-1 text-[11px] font-medium text-foreground/55 hover:bg-black/5 hover:text-foreground"
                >
                  ← Back to chat
                </button>
              </div>
            </>
          ) : (
          <>
          {/* Messages */}
          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {visibleMessages.length === 0 && (
              <div className="space-y-2">
                <p className="text-sm text-foreground/55">
                  I can edit your screening flow, audit it for gaps, or answer questions about how Smart Tenant Chat works.
                </p>
                {[
                  "Audit my current questions and point out anything missing",
                  "Add a question about pets and reject if they have more than 2",
                  "How do branches work?",
                ].map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => setInput(q)}
                    className="block w-full rounded-lg border border-black/8 px-3 py-2 text-left text-xs text-foreground/60 hover:bg-[#f7f9f8] hover:text-foreground"
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}
            {visibleMessages.map((m, i) => {
              const text = getDisplayText(m.content);
              return (
                <div key={i} className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div
                    className={`max-w-[85%] rounded-xl px-3 py-2 text-sm leading-relaxed ${
                      m.role === "user"
                        ? "whitespace-pre-wrap bg-teal-700 text-white"
                        : "bg-[#f7f9f8] text-foreground/85"
                    }`}
                  >
                    {m.role === "user" ? (
                      text
                    ) : (
                      <ReactMarkdown remarkPlugins={[remarkGfm]} components={MD_COMPONENTS}>{text}</ReactMarkdown>
                    )}
                  </div>
                </div>
              );
            })}
            {loading && (
              <div className="flex justify-start">
                <div className="rounded-xl bg-[#f7f9f8] px-3 py-2 text-sm text-foreground/40">
                  {loadingText}
                </div>
              </div>
            )}
            <div ref={bottomRef} />
          </div>

          {/* Input */}
          <div className="border-t border-black/8 p-3">
            <TextareaAutosize
              minRows={2}
              maxRows={8}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder="Ask, audit, or describe a change…"
              disabled={loading || isTranscribing}
              className="w-full resize-none rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 text-sm text-foreground placeholder:text-foreground/45 focus:border-teal-700/50 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-700/15 disabled:opacity-50"
            />
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void (isRecording ? stopRecording() : startRecording())}
                disabled={isTranscribing || loading}
                aria-label={isRecording ? "Stop recording" : "Start recording"}
                className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors disabled:opacity-40 ${
                  isRecording ? "bg-red-500 text-white" : "bg-foreground/8 text-foreground/60 hover:bg-foreground/12 hover:text-foreground/80"
                }`}
              >
                {isRecording && <span className="absolute inset-0 animate-ping rounded-full bg-red-400 opacity-50" />}
                {isTranscribing ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" className="animate-spin" aria-hidden>
                    <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2.5" strokeDasharray="40 20" />
                  </svg>
                ) : (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden>
                    <rect x="9" y="2" width="6" height="13" rx="3" fill="currentColor" />
                    <path d="M5 10a7 7 0 0014 0" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    <line x1="12" y1="19" x2="12" y2="23" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                )}
              </button>
              {isRecording && (
                <span className="font-mono text-xs tabular-nums text-red-500">
                  {`${Math.floor(recordingSeconds / 60)}:${String(recordingSeconds % 60).padStart(2, "0")}`}
                  <span className="ml-1 text-red-400/70">/ 5:00</span>
                </span>
              )}
              <button
                type="button"
                onClick={() => void send()}
                disabled={!input.trim() || loading || isRecording || isTranscribing}
                className="ml-auto rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-medium text-white shadow-sm transition-colors hover:bg-teal-800 disabled:opacity-60"
              >
                {loading ? "Sending…" : "Send"}
              </button>
            </div>
          </div>
          </>
          )}
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onOpenChange(true)}
          aria-label="Open property assistant"
          className="flex h-12 w-12 items-center justify-center rounded-full bg-teal-700 text-white shadow-lg transition-transform hover:scale-105 hover:bg-teal-800"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden>
            <path d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 17l-6.2 4.3 2.4-7.4L2 9.4h7.6L12 2z" fill="currentColor" />
          </svg>
        </button>
      )}
    </div>
  );
}
