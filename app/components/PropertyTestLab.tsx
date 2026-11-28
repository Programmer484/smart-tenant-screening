"use client";

import { useMemo, useState, useCallback, useEffect, useRef } from "react";
import { toast } from "sonner";
import type { LandlordField } from "@/lib/landlord-field";
import { type Question, computeLabel } from "@/lib/question";
import type { Persona, PropertyVariable, AiInstructions } from "@/lib/property";
import {
  walkWithAnswers,
  type WalkTrace,
} from "@/lib/testing/treeWalker";
import { validatePublishableProperty } from "@/lib/property-validation";
import { interpolateVars } from "@/lib/chat-engine";

// ─── Types ───────────────────────────────────────────────────────────────────

type FieldFailure = {
  fieldId: string;
  fieldLabel: string;
  attempted: string | null;
  requirement: string;
  reason: "wrong_value" | "missing" | "should_be_unset";
  questionText: string;
};

type JumpDiagnostics = {
  walkOrder: string[];
  constraints: Array<{
    questionId: string;
    questionText: string;
    isTarget: boolean;
    requiredFieldIds: string[];
    satisfy: { fieldId: string; operator: string; value: string } | null;
    avoid: Array<{ fieldId: string; operator: string; value: string; outcome: string }>;
  }>;
  attempts: Array<{
    label: "solver";
    answers: Record<string, string>;
    failuresAfter: FieldFailure[];
  }>;
  walker: WalkTrace;
};

type JumpFailure = {
  targetText: string;
  failures: FieldFailure[];
  lastAnswers: Record<string, string>;
  diagnostics?: JumpDiagnostics;
};

type Extraction = { fieldId: string; value: string };

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  extracted?: Extraction[];
};

type ChatState = {
  /** Messages exchanged so far. */
  messages: ChatMessage[];
  /** Current state of fields — persona baseline + extracted + manual edits. */
  answers: Record<string, string>;
  sessionStatus: "in_progress" | "rejected" | "qualified" | "completed" | "unknown";
  /** Whether the AI greeting has been requested yet. */
  greeted: boolean;
  /** Last error from the chat API, if any. */
  error?: string;
  /** Counters the chat route hands back for in-memory chats (off-topic count, qualified follow-ups, recapture). */
  server?: Record<string, unknown>;
};

type Props = {
  propertyId: string;
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  aiInstructions: AiInstructions;
  testPersonas: Persona[];
  onTestPersonasChange: (personas: Persona[]) => void;
};

/** Recapture questions the chat has already asked (the chat route returns them in `state`). */
function completedSet(chat: ChatState | undefined, persona?: Persona | null): Set<string> {
  const ids = chat?.server?.completedQIds ?? persona?.completedQIds;
  return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
}

// ─── Tree flattening ─────────────────────────────────────────────────────────

type FlatItem = {
  question: Question;
  /** Decisions chain from root to this question (path id). */
  path: { questionId: string; branchId?: string }[];
  label: string;
  depth: number;
};

// ─── Tree flattening ─────────────────────────────────────────────────────────

function flattenForDisplay(qs: Question[]): FlatItem[] {
  const out: FlatItem[] = [];
  function walk(
    list: Question[],
    parentIndices: number[],
    startIdx: number,
    pathPrefix: FlatItem["path"],
  ) {
    const sorted = [...list].sort((a, b) => a.sort_order - b.sort_order);
    sorted.forEach((q, i) => {
      const myIndices = [...parentIndices, startIdx + i];
      const path: FlatItem["path"] = [...pathPrefix, { questionId: q.id }];
      out.push({ question: q, path, label: computeLabel(myIndices), depth: myIndices.length - 1 });
      const followups = q.branches.filter((b) => b.outcome === "followups");
      let nextIdx = 0;
      for (const b of followups) {
        const branchPath: FlatItem["path"] = [...pathPrefix, { questionId: q.id, branchId: b.id }];
        walk(b.subQuestions, myIndices, nextIdx, branchPath);
        nextIdx += b.subQuestions.length;
      }
    });
  }
  walk(qs, [], 0, []);
  return out;
}

function findQuestion(qs: Question[], id: string): Question | null {
  for (const q of qs) {
    if (q.id === id) return q;
    for (const b of q.branches) {
      const found = findQuestion(b.subQuestions, id);
      if (found) return found;
    }
  }
  return null;
}

// ─── Trace helpers (for tree highlight) ──────────────────────────────────────

type NodeState = "visited" | "rejected-here" | "qualified-here" | "pending-here" | "skipped";

function stateForQuestion(trace: WalkTrace | null, qid: string): NodeState {
  if (!trace) return "skipped";
  const isVisited = trace.visited.some((s) => s.questionId === qid && !s.branchId);
  if (!isVisited) return "skipped";
  if (trace.terminal.kind === "rejected" && trace.terminal.questionId === qid) return "rejected-here";
  if (trace.terminal.kind === "pending" && trace.terminal.questionId === qid) return "pending-here";
  if (trace.terminal.kind === "qualified") {
    const last = [...trace.visited].reverse().find((s) => !s.branchId);
    if (last && last.questionId === qid) return "qualified-here";
  }
  return "visited";
}

function stateForBranch(trace: WalkTrace | null, qid: string, bid: string): NodeState {
  if (!trace) return "skipped";
  const taken = trace.visited.some((s) => s.questionId === qid && s.branchId === bid);
  return taken ? "visited" : "skipped";
}

const NODE_STATE_CLS: Record<NodeState, string> = {
  visited:         "border-teal-300 bg-teal-50",
  "rejected-here": "border-red-400 bg-red-50",
  "qualified-here":"border-emerald-400 bg-emerald-50",
  "pending-here":  "border-amber-400 bg-amber-50",
  skipped:         "border-foreground/10 bg-white",
};

// ─── Field value input ───────────────────────────────────────────────────────

function FieldValueInput({
  field,
  value,
  onChange,
  compact,
}: {
  field: LandlordField;
  value: string;
  onChange: (v: string) => void;
  compact?: boolean;
}) {
  const base = `w-full rounded-md border border-foreground/12 bg-white text-foreground focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/10 ${
    compact ? "px-2 py-1 text-xs" : "px-2.5 py-1.5 text-sm"
  }`;

  if (field.value_kind === "boolean") {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={base}>
        <option value="">—</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  if (field.value_kind === "enum" && field.options) {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)} className={base}>
        <option value="">—</option>
        {field.options.map((opt) => (
          <option key={opt} value={opt}>{opt}</option>
        ))}
      </select>
    );
  }
  if (field.value_kind === "date") {
    let displayValue = value;
    // YYYY-MM-DD is already what the input wants; Date.parse would read it as UTC
    // and the local getters below would show the previous day west of UTC.
    if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const parsed = Date.parse(value);
      if (!isNaN(parsed)) {
        const date = new Date(parsed);
        const isISO = value.includes("T") || value.includes("Z");
        if (!isISO) {
          const yyyy = date.getFullYear();
          const mm = String(date.getMonth() + 1).padStart(2, "0");
          const dd = String(date.getDate()).padStart(2, "0");
          displayValue = `${yyyy}-${mm}-${dd}`;
        } else {
          const yyyy = date.getUTCFullYear();
          const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
          const dd = String(date.getUTCDate()).padStart(2, "0");
          displayValue = `${yyyy}-${mm}-${dd}`;
        }
      }
    }
    return <input type="date" value={displayValue} onChange={(e) => onChange(e.target.value)} className={base} />;
  }
  if (field.value_kind === "number") {
    return <input type="number" value={value} onChange={(e) => onChange(e.target.value)} className={base} />;
  }
  return <input type="text" value={value} onChange={(e) => onChange(e.target.value)} className={base} />;
}

// ─── Main component ─────────────────────────────────────────────────────────

export default function PropertyTestLab({
  propertyId,
  title,
  description,
  fields,
  questions,
  variables,
  aiInstructions,
  testPersonas,
  onTestPersonasChange,
}: Props) {
  const [personas, setPersonas] = useState<Persona[]>(testPersonas);
  const [activeId, setActiveId] = useState<string | null>(personas[0]?.id ?? null);
  const [chats, setChats] = useState<Record<string, ChatState>>({});
  const [jumpingPathId, setJumpingPathId] = useState<string | null>(null);
  const [editPersonaMeta, setEditPersonaMeta] = useState(false);
  /** When set, the named persona will have its chat auto-started on next tick. */
  const [pendingStartId, setPendingStartId] = useState<string | null>(null);
  /** Latest jump-state validation failure (null when there's no failure to show). */
  const [jumpFailure, setJumpFailure] = useState<JumpFailure | null>(null);
  /** Collapse state for the persona sidebar list (default closed). */
  const [personasOpen, setPersonasOpen] = useState(false);
  /** Collapse state for the answers grid (default closed). */
  const [answersOpen, setAnswersOpen] = useState(false);
  /** Collapse state for the question tree (default closed — chat is the focus). */
  const [treeOpen, setTreeOpen] = useState(false);

  // Persist personas to parent (excluding ephemeral ones).
  useEffect(() => {
    onTestPersonasChange(personas.filter((p) => !p.ephemeral));
  }, [personas, onTestPersonasChange]);

  const treeItems = useMemo(() => flattenForDisplay(questions), [questions]);
  const activePersona = personas.find((p) => p.id === activeId) ?? null;
  const activeChat = activePersona ? chats[activePersona.id] : undefined;
  const liveAnswers = useMemo(
    () => activeChat?.answers ?? activePersona?.answers ?? {},
    [activeChat, activePersona],
  );
  const liveTrace = useMemo(
    () => walkWithAnswers(questions, fields, variables, liveAnswers, completedSet(activeChat, activePersona)),
    [questions, fields, variables, liveAnswers, activeChat, activePersona],
  );
  // The tree highlight should only kick in once the user has actually started
  // something — either pre-filled answers on the persona or started a chat.
  // Otherwise an idle landing view lights Q1 amber ("pending"), which reads
  // as if Q1 is already in progress.
  const treeTrace = useMemo(() => {
    if (!activePersona) return null;
    if (activeChat?.greeted) return liveTrace;
    if (Object.keys(activePersona.answers).length > 0) return liveTrace;
    return null;
  }, [activePersona, activeChat, liveTrace]);

  // ── Persona operations ─────────────────────────────────────────────────

  const callJump = useCallback(
    async (path: FlatItem["path"]) => {
      const pathKey = path.map((s) => `${s.questionId}:${s.branchId ?? ""}`).join(">");
      setJumpingPathId(pathKey);
      // Clear any prior failure or ephemeral persona before retrying.
      setJumpFailure(null);
      try {
        const res = await fetch("/api/property/test-jump-state", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ propertyId, fields, questions, variables, path }),
        });
        const data = await res.json();
        if (!res.ok) {
          toast.error(data.error || "Jump-state failed");
          return;
        }

        const targetQ = findQuestion(questions, path[path.length - 1].questionId);
        const targetText = targetQ?.text || path[path.length - 1].questionId;

        if (data.ok === false) {
          // Field-level failure after retry. Don't create a persona; show banner.
          setJumpFailure({
            targetText,
            failures: Array.isArray(data.failures) ? (data.failures as FieldFailure[]) : [],
            lastAnswers: (data.lastAnswers as Record<string, string>) ?? {},
            diagnostics:
              data.diagnostics && typeof data.diagnostics === "object"
                ? (data.diagnostics as JumpDiagnostics)
                : undefined,
          });
          // Drop any existing ephemeral persona — the failed jump replaces it.
          setPersonas((prev) => {
            const next = prev.filter((p) => !p.ephemeral);
            return next;
          });
          // If the previously active persona was ephemeral, deselect.
          setActiveId((prev) => {
            const stillExists = personas.some((p) => p.id === prev && !p.ephemeral);
            return stillExists ? prev : null;
          });
          toast.error("Couldn't autofill answers to reach this question — see the details panel.");
          return;
        }

        // Success: build (or replace) the single ephemeral persona.
        const persona: Persona = {
          id: `jump_${Date.now().toString(36)}`,
          name: `Test → ${truncate(targetText, 48)}`,
          scenario:
            (typeof data.scenario === "string" && data.scenario.trim()) ||
            "Temporary state targeting this point in the flow.",
          answers: (data.answers as Record<string, string>) ?? {},
          completedQIds: Array.isArray(data.completedQIds) ? (data.completedQIds as string[]) : undefined,
          source: "jump",
          ephemeral: true,
        };
        setPersonas((prev) => {
          const withoutEphemeral = prev.filter((p) => !p.ephemeral);
          // Also drop chat state for the discarded ephemeral, if any.
          return [...withoutEphemeral, persona];
        });
        setChats((prev) => {
          const next = { ...prev };
          for (const k of Object.keys(next)) {
            if (k.startsWith("jump_") && k !== persona.id) delete next[k];
          }
          return next;
        });
        setActiveId(persona.id);
        setPendingStartId(persona.id);
      } catch (err) {
        toast.error((err as Error).message);
      } finally {
        setJumpingPathId(null);
      }
    },
    [propertyId, fields, questions, variables, personas],
  );

  const addCustomPersona = useCallback(() => {
    const id = `custom_${Date.now().toString(36)}`;
    const persona: Persona = {
      id,
      name: "New persona",
      scenario: "",
      answers: {},
      source: "custom",
    };
    setPersonas((prev) => [...prev, persona]);
    setActiveId(id);
    setEditPersonaMeta(true);
  }, []);

  const deletePersona = useCallback(
    (id: string) => {
      setPersonas((prev) => prev.filter((p) => p.id !== id));
      setChats((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      if (activeId === id) {
        const remaining = personas.filter((p) => p.id !== id);
        setActiveId(remaining[0]?.id ?? null);
      }
    },
    [activeId, personas],
  );

  const updatePersona = useCallback((id: string, patch: Partial<Persona>) => {
    setPersonas((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  }, []);

  const updatePersonaAnswer = useCallback(
    (id: string, fid: string, value: string) => {
      setPersonas((prev) =>
        prev.map((p) => {
          if (p.id !== id) return p;
          const next = { ...p.answers };
          if (value === "") delete next[fid];
          else next[fid] = value;
          return { ...p, answers: next };
        }),
      );
      // If a chat is in flight on this persona, mirror the edit into live answers.
      setChats((prev) => {
        const existing = prev[id];
        if (!existing) return prev;
        const nextAnswers = { ...existing.answers };
        if (value === "") delete nextAnswers[fid];
        else nextAnswers[fid] = value;
        return { ...prev, [id]: { ...existing, answers: nextAnswers } };
      });
    },
    [],
  );

  // ── Chat operations ────────────────────────────────────────────────────

  const buildChatPayload = useCallback(
    (state: ChatState, apiMessages: { role: "user" | "assistant"; content: string }[], skipExtraction?: boolean) => ({
      title,
      description,
      fields,
      questions,
      variables,
      aiInstructions,
      answers: state.answers,
      state: state.server,
      messages: apiMessages,
      propertyId,
      // Chat against the saved draft being edited here, not the published snapshot.
      preview: true,
      skipExtraction,
      // No sessionId — chat stays in-memory and is NOT persisted to applicants.
    }),
    [title, description, fields, questions, variables, aiInstructions, propertyId],
  );

  const callChat = useCallback(
    async (
      persona: Persona,
      state: ChatState,
      apiMessages: { role: "user" | "assistant"; content: string }[],
      skipExtraction?: boolean,
    ): Promise<{ reply: string; extracted: Extraction[]; sessionStatus: string; server?: Record<string, unknown> } | { error: string }> => {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildChatPayload(state, apiMessages, skipExtraction)),
      });
      const data = await res.json();
      if (!res.ok) {
        return { error: data.error || `Request failed (${res.status})` };
      }
      const extracted: Extraction[] = Array.isArray(data.extracted)
        ? (data.extracted as Extraction[]).filter(
            (x) => typeof x?.fieldId === "string" && typeof x?.value === "string",
          )
        : [];
      return {
        reply: typeof data.reply === "string" ? data.reply : "",
        extracted,
        sessionStatus: typeof data.sessionStatus === "string" ? data.sessionStatus : "in_progress",
        server: data.state && typeof data.state === "object" ? data.state : undefined,
      };
    },
    [buildChatPayload],
  );

  // Auto-start the chat for the persona requested by jump.
  useEffect(() => {
    if (!pendingStartId) return;
    const persona = personas.find((p) => p.id === pendingStartId);
    if (!persona) {
      // Persona vanished before we got a chance — abandon.
      setPendingStartId(null);
      return;
    }
    setPendingStartId(null);
    void (async () => { await startChatRef.current?.(persona); })();
  }, [pendingStartId, personas]);

  // Stable handle to startChat so the auto-start effect can call it without
  // depending on the function (which is itself a closure over `chats`).
  const startChatRef = useRef<((p: Persona) => Promise<void>) | null>(null);

  const startChat = useCallback(
    async (persona: Persona) => {
      const state: ChatState = chats[persona.id] ?? {
        messages: [],
        answers: { ...persona.answers },
        sessionStatus: "in_progress",
        greeted: false,
        // Seed the chat route's in-memory state so it skips recapture questions the jump passed.
        server: persona.completedQIds?.length ? { completedQIds: persona.completedQIds } : undefined,
      };
      // Use a synthetic prompt so the AI produces the next-question greeting.
      const greetPrompt = persona.answers && Object.keys(persona.answers).length > 0
        ? "(start of conversation — the applicant is already partway through. Greet briefly and ask the next pending screening question. Do NOT re-ask anything already answered.)"
        : "(start of conversation — greet briefly and ask the first screening question.)";

      const result = await callChat(persona, state, [{ role: "user", content: greetPrompt }], true);
      if ("error" in result) {
        toast.error(result.error);
        setChats((prev) => ({
          ...prev,
          [persona.id]: { ...state, greeted: true, error: result.error },
        }));
        return;
      }

      const nextAnswers = { ...state.answers };
      for (const { fieldId, value } of result.extracted) {
        if (fields.some((f) => f.id === fieldId)) nextAnswers[fieldId] = value;
      }
      const assistantMsg: ChatMessage = {
        id: `m_${Date.now().toString(36)}`,
        role: "assistant",
        text: result.reply,
        extracted: result.extracted,
      };
      setChats((prev) => ({
        ...prev,
        [persona.id]: {
          messages: [assistantMsg],
          answers: nextAnswers,
          sessionStatus: result.sessionStatus as ChatState["sessionStatus"],
          server: result.server,
          greeted: true,
        },
      }));
    },
    [chats, callChat, fields],
  );

  // Keep the ref pointed at the latest startChat so the auto-start effect picks it up.
  useEffect(() => {
    startChatRef.current = startChat;
  }, [startChat]);

  const sendUserMessage = useCallback(
    async (persona: Persona, text: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const state = chats[persona.id];
      if (!state) return;

      const userMsg: ChatMessage = {
        id: `m_${Date.now().toString(36)}`,
        role: "user",
        text: trimmed,
      };
      // Optimistic insert.
      setChats((prev) => ({
        ...prev,
        [persona.id]: { ...state, messages: [...state.messages, userMsg] },
      }));

      const apiHistory = [...state.messages, userMsg].map((m) => ({
        role: m.role,
        content: m.text,
      }));

      const result = await callChat(persona, state, apiHistory);
      if ("error" in result) {
        setChats((prev) => {
          const cur = prev[persona.id];
          if (!cur) return prev;
          return {
            ...prev,
            [persona.id]: {
              ...cur,
              messages: [
                ...cur.messages,
                {
                  id: `m_${Date.now().toString(36)}`,
                  role: "assistant",
                  text: `(error) ${result.error}`,
                },
              ],
              error: result.error,
            },
          };
        });
        return;
      }

      setChats((prev) => {
        const cur = prev[persona.id];
        if (!cur) return prev;
        const nextAnswers = { ...cur.answers };
        for (const { fieldId, value } of result.extracted) {
          if (fields.some((f) => f.id === fieldId)) nextAnswers[fieldId] = value;
        }
        const assistantMsg: ChatMessage = {
          id: `m_${Date.now().toString(36)}_a`,
          role: "assistant",
          text: result.reply,
          extracted: result.extracted,
        };
        return {
          ...prev,
          [persona.id]: {
            ...cur,
            messages: [...cur.messages, assistantMsg],
            answers: nextAnswers,
            sessionStatus: result.sessionStatus as ChatState["sessionStatus"],
          server: result.server,
            error: undefined,
          },
        };
      });
    },
    [chats, callChat, fields],
  );

  const resetChat = useCallback((persona: Persona) => {
    setChats((prev) => {
      const next = { ...prev };
      delete next[persona.id];
      return next;
    });
  }, []);

  const updateLiveAnswer = useCallback(
    (persona: Persona, fid: string, value: string) => {
      setChats((prev) => {
        const cur = prev[persona.id] ?? {
          messages: [],
          answers: { ...persona.answers },
          sessionStatus: "in_progress" as const,
          greeted: false,
          server: persona.completedQIds?.length ? { completedQIds: persona.completedQIds } : undefined,
        };
        const next = { ...cur.answers };
        if (value === "") delete next[fid];
        else next[fid] = value;
        return { ...prev, [persona.id]: { ...cur, answers: next } };
      });
    },
    [],
  );

  const recaptureQuestions = useMemo(
    () => treeItems
      .filter((t) => t.question.recapture)
      .map((t) => ({ ...t.question, text: interpolateVars(t.question.text, variables) })),
    [treeItems, variables],
  );

  /** Mark a recapture question as already re-asked — on the live chat if one is running, else on the persona. */
  const setPersonaCompleted = useCallback(
    (persona: Persona, qid: string, done: boolean) => {
      const toggle = (ids: string[]) => (done ? [...new Set([...ids, qid])] : ids.filter((x) => x !== qid));
      const chat = chats[persona.id];
      if (chat?.greeted) {
        const next = toggle([...completedSet(chat, persona)]);
        setChats((prev) => ({ ...prev, [persona.id]: { ...chat, server: { ...chat.server, completedQIds: next } } }));
      } else {
        updatePersona(persona.id, { completedQIds: toggle(persona.completedQIds ?? []) });
      }
    },
    [chats, updatePersona],
  );

  const canAct = fields.length > 0 && questions.length > 0;

  const validationIssues = useMemo(
    () => validatePublishableProperty({ fields, questions, variables }),
    [fields, questions, variables],
  );

  // ── Render ─────────────────────────────────────────────────────────────

  return (
    <div className="space-y-4">
      <div>
        <h3 className="text-sm font-medium text-foreground/80">Test lab</h3>
        <p className="text-xs text-foreground/60">
          Roleplay as the tenant to verify your flow. Generate personas, or hit <strong>▶ Test from here</strong> on any question to jump straight into the chat at that point.
        </p>
      </div>

      {!canAct && (
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-sm text-amber-900">
          Define at least one field and one question before testing.
        </div>
      )}

      {canAct && validationIssues.length > 0 && (
        <ValidationBanner issues={validationIssues} />
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px,1fr]">
        {/* ── Persona sidebar ── */}
        <aside className="space-y-3">
          <button
            type="button"
            onClick={() => setPersonasOpen((o) => !o)}
            className="flex w-full items-center justify-between rounded-lg border border-black/8 bg-white px-3 py-2 text-left text-xs font-medium text-foreground/75 hover:bg-[#f7f9f8]"
          >
            <span>
              Saved personas{" "}
              <span className="ml-1 rounded-full bg-foreground/5 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/55">
                {personas.filter((p) => !p.ephemeral).length}
              </span>
            </span>
            <span className={`transition-transform ${personasOpen ? "rotate-90" : ""}`}>▸</span>
          </button>

          {personasOpen && (
            <>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={addCustomPersona}
                  disabled={!canAct}
                  className="w-full rounded-lg border border-black/10 px-2 py-1.5 text-xs font-medium text-foreground/70 transition-colors hover:bg-[#f7f9f8] disabled:opacity-40"
                  title="Add a blank persona"
                >
                  + New Persona
                </button>
              </div>

              {personas.filter((p) => !p.ephemeral).length === 0 && (
                <p className="text-xs text-foreground/45">
                  No personas yet. Or hit <strong>▶ Test from here</strong> on a question below to start an ad-hoc test.
                </p>
              )}

              <ul className="space-y-1.5">
                {personas.filter((p) => !p.ephemeral).map((p) => {
                  const chatState = chats[p.id];
                  const status = chatState?.sessionStatus;
                  const trace = walkWithAnswers(questions, fields, variables, chatState?.answers ?? p.answers, completedSet(chatState, p));
                  const isActive = activeId === p.id;
                  return (
                    <li key={p.id}>
                      <button
                        type="button"
                        onClick={() => { setActiveId(p.id); setEditPersonaMeta(false); setJumpFailure(null); }}
                        className={`w-full rounded-lg border px-3 py-2 text-left transition-colors ${
                          isActive ? "border-teal-500 bg-teal-50/60 shadow-sm" : "border-black/8 bg-white hover:bg-[#f7f9f8]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate text-sm font-medium text-foreground/90">{p.name}</span>
                          <OutcomeChip status={status} trace={trace} />
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-foreground/55">{p.scenario || "(no description)"}</p>
                        <div className="mt-1 flex items-center gap-1.5">
                          {p.source === "custom" && <Tag color="violet">Custom</Tag>}
                          {chatState && chatState.messages.length > 0 && (
                            <Tag color="teal">{chatState.messages.length} msg{chatState.messages.length === 1 ? "" : "s"}</Tag>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}

          {/* Ephemeral jump persona is always shown distinct from the saved list. */}
          {personas.some((p) => p.ephemeral) && (() => {
            const ephemeral = personas.find((p) => p.ephemeral)!;
            const chatState = chats[ephemeral.id];
            const trace = walkWithAnswers(questions, fields, variables, chatState?.answers ?? ephemeral.answers, completedSet(chatState, ephemeral));
            const isActive = activeId === ephemeral.id;
            return (
              <button
                type="button"
                onClick={() => { setActiveId(ephemeral.id); setEditPersonaMeta(false); setJumpFailure(null); }}
                className={`w-full rounded-lg border-2 border-dashed px-3 py-2 text-left transition-colors ${
                  isActive ? "border-indigo-500 bg-indigo-50/60 shadow-sm" : "border-indigo-200 bg-white hover:bg-indigo-50/40"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-sm font-medium text-foreground/90">{ephemeral.name}</span>
                  <OutcomeChip status={chatState?.sessionStatus} trace={trace} />
                </div>
                <p className="mt-0.5 line-clamp-2 text-[11px] text-foreground/55">{ephemeral.scenario}</p>
                <div className="mt-1 flex items-center gap-1.5">
                  <Tag color="indigo">Temporary</Tag>
                </div>
              </button>
            );
          })()}
        </aside>

        {/* ── Main pane ── */}
        <section className="space-y-4">
          {jumpFailure && (
            <JumpFailureBanner failure={jumpFailure} onDismiss={() => setJumpFailure(null)} />
          )}

          {activePersona ? (
            <>
              <PersonaHeader
                persona={activePersona}
                chatState={activeChat}
                trace={liveTrace}
                editing={editPersonaMeta}
                onToggleEdit={() => setEditPersonaMeta((e) => !e)}
                onChange={(patch) => updatePersona(activePersona.id, patch)}
                onReset={() => resetChat(activePersona)}
                onDelete={() => deletePersona(activePersona.id)}
              />

              {/* Chat takes the whole row when answers is collapsed; reflows
                  to a sidebar layout only when the landlord opens it. */}
              <div className={
                answersOpen
                  ? "grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr),320px]"
                  : "space-y-3"
              }>
                <ChatRegion
                  persona={activePersona}
                  chatState={activeChat}
                  fields={fields}
                  onStart={() => startChat(activePersona)}
                  onSend={(text) => sendUserMessage(activePersona, text)}
                />

                <AnswersGrid
                  fields={fields}
                  answers={liveAnswers}
                  recaptureQuestions={recaptureQuestions}
                  completedQIds={completedSet(activeChat, activePersona)}
                  onToggleCompleted={(qid, done) => setPersonaCompleted(activePersona, qid, done)}
                  chatActive={!!activeChat?.greeted}
                  open={answersOpen}
                  onToggle={() => setAnswersOpen((o) => !o)}
                  onChange={(fid, value) => {
                    if (activeChat?.greeted) {
                      updateLiveAnswer(activePersona, fid, value);
                    } else {
                      updatePersonaAnswer(activePersona.id, fid, value);
                    }
                  }}
                />
              </div>
            </>
          ) : !jumpFailure && (
            <div className="rounded-lg border border-dashed border-foreground/15 bg-[#f7f9f8] p-8 text-center text-sm text-foreground/55">
              No persona selected. Open the sidebar, generate a starter set, or hit <strong>▶ Test from here</strong> on any question below.
            </div>
          )}

          <CollapsibleTree
            open={treeOpen}
            onToggle={() => setTreeOpen((o) => !o)}
            count={treeItems.length}
          >
            <TreeVisualization
              items={treeItems}
              trace={treeTrace}
              onJump={callJump}
              jumpingPathId={jumpingPathId}
              canJump={canAct}
            />
          </CollapsibleTree>
        </section>
      </div>
    </div>
  );
}

// ─── Persona header ──────────────────────────────────────────────────────────

function PersonaHeader({
  persona,
  chatState,
  trace,
  editing,
  onToggleEdit,
  onChange,
  onReset,
  onDelete,
}: {
  persona: Persona;
  chatState?: ChatState;
  trace: WalkTrace;
  editing: boolean;
  onToggleEdit: () => void;
  onChange: (patch: Partial<Persona>) => void;
  onReset: () => void;
  onDelete: () => void;
}) {
  return (
    <div className="rounded-xl border border-black/8 bg-white p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          {editing ? (
            <input
              type="text"
              value={persona.name}
              onChange={(e) => onChange({ name: e.target.value })}
              className="w-full rounded-md border border-foreground/12 bg-white px-2.5 py-1 text-sm font-semibold text-foreground/90 focus:border-teal-700/40 focus:outline-none"
            />
          ) : (
            <div className="flex items-center gap-2">
              <h4 className="truncate text-sm font-semibold text-foreground/90">{persona.name}</h4>
              <OutcomeChip status={chatState?.sessionStatus} trace={trace} />
            </div>
          )}
          {editing ? (
            <textarea
              value={persona.scenario}
              onChange={(e) => onChange({ scenario: e.target.value })}
              rows={2}
              placeholder="One sentence describing this persona"
              className="mt-2 w-full resize-none rounded-md border border-foreground/12 bg-white px-2.5 py-1.5 text-xs text-foreground/80 focus:border-teal-700/40 focus:outline-none"
            />
          ) : (
            <p className="mt-0.5 text-xs text-foreground/55">{persona.scenario || "(no description)"}</p>
          )}
        </div>
        <div className="flex shrink-0 gap-1.5">
          <button
            type="button"
            onClick={onToggleEdit}
            className={`rounded-md border px-2 py-1 text-[11px] font-medium transition-colors ${
              editing ? "border-teal-500 bg-teal-50 text-teal-700" : "border-black/10 text-foreground/65 hover:bg-[#f7f9f8]"
            }`}
          >
            {editing ? "Done" : "Edit"}
          </button>
          {chatState && chatState.messages.length > 0 && (
            <button
              type="button"
              onClick={onReset}
              className="rounded-md border border-black/10 px-2 py-1 text-[11px] font-medium text-foreground/65 transition-colors hover:bg-[#f7f9f8]"
              title="Reset the chat for this persona — answers stay"
            >
              Reset chat
            </button>
          )}
          <button
            type="button"
            onClick={onDelete}
            className="rounded-md border border-red-200 px-2 py-1 text-[11px] font-medium text-red-700 transition-colors hover:bg-red-50"
          >
            Delete
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Chat region ─────────────────────────────────────────────────────────────

function ChatRegion({
  persona,
  chatState,
  fields,
  onStart,
  onSend,
}: {
  persona: Persona;
  chatState?: ChatState;
  fields: LandlordField[];
  onStart: () => Promise<void>;
  onSend: (text: string) => Promise<void>;
}) {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [starting, setStarting] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatState?.messages.length]);

  const lastSessionStatus = chatState?.sessionStatus ?? "in_progress";
  const chatOver = lastSessionStatus === "rejected" || lastSessionStatus === "completed";

  if (!chatState?.greeted) {
    return (
      <div className="rounded-xl border border-black/8 bg-white p-4 shadow-sm">
        <h5 className="text-xs font-semibold uppercase tracking-wider text-foreground/40">Chat</h5>
        <p className="mt-2 text-xs text-foreground/60">
          Pre-fill any answers below, then click to start the conversation. The AI will greet you and ask the next pending question — answer as this persona would.
        </p>
        <button
          type="button"
          disabled={starting}
          onClick={async () => {
            setStarting(true);
            try { await onStart(); } finally { setStarting(false); }
          }}
          className="mt-3 rounded-lg bg-teal-700 px-4 py-1.5 text-xs font-medium text-white shadow-sm transition-opacity hover:opacity-90 disabled:opacity-40"
        >
          {starting ? "Starting chat…" : "Start chat as this persona"}
        </button>
      </div>
    );
  }

  return (
    <div className="rounded-xl border border-black/8 bg-white shadow-sm">
      <div className="flex items-center justify-between border-b border-foreground/8 px-4 py-2">
        <h5 className="text-xs font-semibold uppercase tracking-wider text-foreground/40">Chat (as {persona.name})</h5>
        <SessionStatusChip status={lastSessionStatus} />
      </div>
      <div className="max-h-[70vh] min-h-[400px] overflow-y-auto px-4 py-3">
        <ul className="space-y-3">
          {chatState.messages.map((m) => (
            <li key={m.id} className={m.role === "assistant" ? "" : "flex flex-col items-end"}>
              <div
                className={`max-w-[85%] rounded-lg px-3 py-2 text-sm ${
                  m.role === "assistant"
                    ? "bg-[#f7f9f8] text-foreground/90"
                    : "bg-teal-700 text-white"
                }`}
              >
                {m.text}
              </div>
              {m.extracted && m.extracted.length > 0 && (
                <div className={`mt-1 flex max-w-[85%] flex-wrap gap-1 ${m.role === "assistant" ? "" : "justify-end"}`}>
                  <span className="text-[9px] font-semibold uppercase tracking-wider text-foreground/40">
                    {m.role === "assistant" ? "extracted" : "from this reply"}
                  </span>
                  {m.extracted.map((e, i) => {
                    const f = fields.find((x) => x.id === e.fieldId);
                    return (
                      <span
                        key={i}
                        className="rounded-full border border-teal-200 bg-teal-50 px-1.5 py-0.5 text-[10px] font-medium text-teal-800"
                        title={e.fieldId}
                      >
                        {f?.label || e.fieldId}: <span className="font-semibold">{e.value}</span>
                      </span>
                    );
                  })}
                </div>
              )}
            </li>
          ))}
        </ul>
        <div ref={bottomRef} />
      </div>
      <div className="border-t border-foreground/8 p-3">
        {chatOver ? (
          <p className="text-xs text-foreground/55">
            Conversation closed ({lastSessionStatus}). Reset chat to retry, or edit answers and start a new chat.
          </p>
        ) : (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              const text = input;
              if (!text.trim() || sending) return;
              setSending(true);
              setInput("");
              try { await onSend(text); } finally { setSending(false); }
            }}
            className="flex gap-2"
          >
            <input
              type="text"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="Reply as the tenant…"
              disabled={sending}
              className="flex-1 rounded-md border border-foreground/12 bg-white px-3 py-1.5 text-sm focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/10"
            />
            <button
              type="submit"
              disabled={sending || !input.trim()}
              className="rounded-md bg-teal-700 px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-40"
            >
              {sending ? "…" : "Send"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}

// ─── Answers grid ────────────────────────────────────────────────────────────

function AnswersGrid({
  fields,
  answers,
  recaptureQuestions,
  completedQIds,
  onToggleCompleted,
  chatActive,
  open,
  onToggle,
  onChange,
}: {
  fields: LandlordField[];
  answers: Record<string, string>;
  recaptureQuestions: Question[];
  completedQIds: Set<string>;
  onToggleCompleted: (qid: string, done: boolean) => void;
  chatActive: boolean;
  open: boolean;
  onToggle: () => void;
  onChange: (fid: string, value: string) => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const filledCount = Object.keys(answers).filter((k) => answers[k]).length;
  const filledFields = fields.filter((f) => (answers[f.id] ?? "") !== "");
  const visibleFields = open && showAll ? fields : filledFields;

  return (
    <div className="self-start rounded-xl border border-black/8 bg-white shadow-sm lg:sticky lg:top-4">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between rounded-t-xl px-4 py-2 text-left hover:bg-[#f7f9f8]"
      >
        <h5 className="text-xs font-semibold uppercase tracking-wider text-foreground/40">
          Collected{" "}
          <span className="ml-1 rounded-full bg-foreground/5 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/55">
            {filledCount}/{fields.length}
          </span>
        </h5>
        <span className={`text-foreground/40 transition-transform ${open ? "rotate-90" : ""}`}>▸</span>
      </button>
      {open && (
        <div className="border-t border-foreground/8 p-4">
          {filledCount === 0 && !showAll && (
            <p className="mb-2 text-[10px] leading-snug text-foreground/45">
              Nothing collected yet — the AI will fill these in as the chat progresses.
            </p>
          )}
          {visibleFields.length > 0 && (
            <ul className="space-y-2">
              {visibleFields.map((f) => {
                const value = answers[f.id] ?? "";
                return (
                  <li key={f.id}>
                    <label className="block">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-[11px] font-medium text-foreground/70" title={`${f.label} (${f.id})`}>
                          {f.label || f.id}
                        </span>
                        <span className="shrink-0 text-[9px] uppercase tracking-wider text-foreground/35">{f.value_kind}</span>
                      </span>
                    </label>
                    <div className="mt-1 flex items-center gap-1.5">
                      <FieldValueInput field={f} value={value} onChange={(v) => onChange(f.id, v)} compact />
                      {value !== "" && (
                        <button
                          type="button"
                          onClick={() => onChange(f.id, "")}
                          className="shrink-0 rounded text-xs text-foreground/40 hover:text-red-600"
                          title="Clear"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          {recaptureQuestions.length > 0 && (
            <div className="mt-3 border-t border-foreground/8 pt-3">
              <p className="text-[11px] font-medium text-foreground/70">Re-asked questions</p>
              <p className="mb-1.5 text-[10px] leading-snug text-foreground/45">
                These re-ask a field collected earlier. Tick one to treat the current value as the re-asked answer; unticked, the chat asks it.
              </p>
              <ul className="space-y-1.5">
                {recaptureQuestions.map((q) => {
                  const labels = q.fieldIds.map((fid) => fields.find((f) => f.id === fid)?.label ?? fid).join(", ");
                  return (
                    <li key={q.id}>
                      <label className="flex items-start gap-2 text-[11px] text-foreground/70">
                        <input
                          type="checkbox"
                          className="mt-0.5"
                          checked={completedQIds.has(q.id)}
                          onChange={(e) => onToggleCompleted(q.id, e.target.checked)}
                        />
                        <span className="min-w-0">
                          <span className="line-clamp-2" title={q.text}>{q.text}</span>
                          <span className="text-[10px] text-foreground/45">Already re-asked · {labels}</span>
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          <button
            type="button"
            onClick={() => setShowAll((s) => !s)}
            className="mt-3 w-full rounded-md border border-dashed border-foreground/15 px-2 py-1 text-[10px] font-medium text-foreground/55 transition-colors hover:bg-[#f7f9f8]"
          >
            {showAll
              ? `Hide empty fields`
              : `+ Edit fields manually (${fields.length - filledCount} unset)`}
          </button>
          {showAll && (
            <p className="mt-2 text-[10px] leading-snug text-foreground/45">
              {chatActive
                ? "Overrides apply to the next AI turn — past messages stay."
                : "Pre-fill any fields the persona should start with. The AI will skip questions whose fields are already filled."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

// ─── Validation banner (non-blocking) ────────────────────────────────────────

function ValidationBanner({ issues }: { issues: { section: string; label: string; message: string }[] }) {
  const [open, setOpen] = useState(false);
  const preview = issues.slice(0, 3);
  const more = issues.length - preview.length;
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-sm text-amber-900">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p className="font-medium">
            ⚠ Your flow has {issues.length} unfinished {issues.length === 1 ? "issue" : "issues"} — testing will still run but the AI may behave unexpectedly.
          </p>
          <p className="mt-0.5 text-xs text-amber-800/85">
            Fix these in the Questions/Fields tabs to make tests reliable.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="shrink-0 rounded-md border border-amber-300 px-2 py-1 text-[11px] font-medium text-amber-900 hover:bg-amber-100"
        >
          {open ? "Hide" : "Show"}
        </button>
      </div>
      {open && (
        <ul className="mt-2 space-y-1 text-xs">
          {issues.map((iss, i) => (
            <li key={i} className="flex items-baseline gap-2">
              <span className="shrink-0 rounded bg-amber-200/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-900">
                {iss.label}
              </span>
              <span className="text-amber-900/85">{iss.message}</span>
            </li>
          ))}
        </ul>
      )}
      {!open && more > 0 && (
        <p className="mt-1 text-[11px] text-amber-800/70">
          First {preview.length}: {preview.map((p) => p.label).join(", ")}{more > 0 ? ` and ${more} more` : ""}.
        </p>
      )}
    </div>
  );
}

// ─── Jump failure banner ─────────────────────────────────────────────────────

function JumpFailureBanner({
  failure,
  onDismiss,
}: {
  failure: JumpFailure;
  onDismiss: () => void;
}) {
  const [showDiag, setShowDiag] = useState(false);
  const diag = failure.diagnostics;
  const hasWalkerOnlyFailure = failure.failures.every((f) => f.fieldId === "(walker)");

  return (
    <div className="rounded-xl border border-red-300 bg-red-50 p-4 shadow-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h4 className="text-sm font-semibold text-red-900">
            Couldn&apos;t autofill answers to reach &quot;{truncate(failure.targetText, 80)}&quot;
          </h4>
          <p className="mt-0.5 text-xs text-red-800/85">
            {hasWalkerOnlyFailure
              ? "The solver's values passed the constraint check we built, but the deterministic walker still routes somewhere else. That usually means our constraint chain is missing something the walker enforces. Open Diagnostics for the raw trace."
              : "Your question rules contradict each other on this path, so no answers can reach it. Adjust the conflicting rules below (or pick a different target) and try again."}
          </p>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className="shrink-0 rounded-md border border-red-200 px-2 py-1 text-[11px] font-medium text-red-700 hover:bg-red-100"
        >
          Dismiss
        </button>
      </div>

      <ul className="mt-3 space-y-1.5">
        {failure.failures.map((f, i) => (
          <li key={i} className="rounded-md border border-red-200 bg-white/80 px-3 py-2 text-xs">
            <div className="flex items-baseline justify-between gap-2">
              <span className="font-mono font-medium text-red-900">{f.fieldLabel}</span>
              <span className="text-[10px] uppercase tracking-wider text-red-700/70">
                {f.reason === "missing" ? "missing" : f.reason === "should_be_unset" ? "should be unset" : "wrong value"}
              </span>
            </div>
            <div className="mt-0.5 text-red-900/80">
              <span>at: </span>
              <span className="italic">&quot;{truncate(f.questionText, 60)}&quot;</span>
            </div>
            <div className="mt-0.5 text-red-900/80">
              <span>tried: </span>
              <span className="font-mono">{f.attempted === null ? "(not set)" : `"${f.attempted}"`}</span>
            </div>
            <div className="mt-0.5 text-red-900/80">
              <span>needed: </span>
              <span>{f.requirement}</span>
            </div>
          </li>
        ))}
      </ul>

      {diag && (
        <div className="mt-3 border-t border-red-200 pt-3">
          <button
            type="button"
            onClick={() => setShowDiag((o) => !o)}
            className="text-[11px] font-medium text-red-900 hover:underline"
          >
            {showDiag ? "▼" : "▶"} Diagnostics — see what we asked the model vs. what the walker did
          </button>
          {showDiag && <JumpDiagnosticsPanel diagnostics={diag} />}
        </div>
      )}
    </div>
  );
}

function JumpDiagnosticsPanel({ diagnostics }: { diagnostics: JumpDiagnostics }) {
  const { constraints, attempts, walker } = diagnostics;
  return (
    <div className="mt-3 space-y-3 text-[11px]">
      {/* Walker terminal — most useful single fact. */}
      <DiagSection title="Walker actually ended at">
        <div className="font-mono text-red-900/85">
          {walker.terminal.kind === "qualified" && "qualified — walker reached the end without pausing"}
          {walker.terminal.kind === "rejected" && (
            <>
              rejected at <span className="font-semibold">{walker.terminal.questionId}</span> via{" "}
              <span className="font-semibold">{walker.terminal.branchId}</span>
              <div className="mt-0.5 text-red-900/70">{walker.terminal.reason}</div>
            </>
          )}
          {walker.terminal.kind === "pending" && (
            <>
              pending at <span className="font-semibold">{walker.terminal.questionId}</span>, missing fields:{" "}
              <span className="font-semibold">
                {walker.terminal.missingFieldIds.join(", ") || "(none)"}
              </span>
            </>
          )}
        </div>
        <div className="mt-1 text-red-900/65">
          visited:{" "}
          <span className="font-mono">
            {walker.visited
              .map((s) => (s.branchId ? `${s.questionId}→${s.branchId}` : s.questionId))
              .join("  ›  ") || "(nothing)"}
          </span>
        </div>
      </DiagSection>

      {/* Constraint chain — what we told the model to satisfy. */}
      <DiagSection title={`Constraint chain we built (${constraints.length} step${constraints.length === 1 ? "" : "s"})`}>
        <ol className="space-y-1.5">
          {constraints.map((c, i) => (
            <li key={i} className="rounded border border-red-200 bg-white/70 px-2 py-1.5">
              <div className="flex items-baseline justify-between gap-2">
                <span className="font-mono font-medium text-red-900">
                  {i + 1}. {c.questionId}
                  {c.isTarget && <span className="ml-1 rounded bg-red-200 px-1 text-[9px] uppercase tracking-wider">target</span>}
                </span>
              </div>
              <div className="mt-0.5 italic text-red-900/70">&quot;{truncate(c.questionText, 80)}&quot;</div>
              {c.requiredFieldIds.length > 0 && (
                <div className="mt-0.5 text-red-900/75">
                  required fields: <span className="font-mono">[{c.requiredFieldIds.join(", ")}]</span>
                </div>
              )}
              {c.satisfy && (
                <div className="mt-0.5 text-red-900/75">
                  must satisfy:{" "}
                  <span className="font-mono">
                    {c.satisfy.fieldId} {c.satisfy.operator} {c.satisfy.value}
                  </span>
                </div>
              )}
              {c.avoid.length > 0 && (
                <div className="mt-0.5 text-red-900/75">
                  must avoid:
                  <ul className="ml-3 list-disc">
                    {c.avoid.map((a, j) => (
                      <li key={j} className="font-mono">
                        {a.fieldId} {a.operator} {a.value} <span className="text-red-900/55">→ {a.outcome}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </li>
          ))}
        </ol>
      </DiagSection>

      <DiagSection title={`Solver attempts (${attempts.length})`}>
        <ol className="space-y-1.5">
          {attempts.map((a, i) => (
            <li key={i} className="rounded border border-red-200 bg-white/70 px-2 py-1.5">
              <div className="font-mono font-medium text-red-900">
                {i + 1}. {a.label}
                <span className="ml-2 text-[10px] font-normal uppercase tracking-wider text-red-700/65">
                  {a.failuresAfter.length === 0
                    ? "passed"
                    : `${a.failuresAfter.length} failure${a.failuresAfter.length === 1 ? "" : "s"}`}
                </span>
              </div>
              <div className="mt-1 text-red-900/75">answers produced:</div>
              <pre className="mt-0.5 overflow-x-auto rounded bg-red-100/50 px-2 py-1 font-mono text-[10px] leading-tight text-red-900">
                {Object.keys(a.answers).length === 0
                  ? "(empty)"
                  : JSON.stringify(a.answers, null, 2)}
              </pre>
              {a.failuresAfter.length > 0 && (
                <details className="mt-1">
                  <summary className="cursor-pointer text-red-900/75 hover:underline">
                    failures after this attempt
                  </summary>
                  <ul className="ml-3 mt-1 list-disc space-y-0.5">
                    {a.failuresAfter.map((f, j) => (
                      <li key={j} className="text-red-900/80">
                        <span className="font-mono">{f.fieldId}</span> at{" "}
                        <span className="italic">&quot;{truncate(f.questionText, 50)}&quot;</span>:{" "}
                        {f.requirement}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </li>
          ))}
        </ol>
      </DiagSection>
    </div>
  );
}

function DiagSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="mb-1 text-[10px] font-semibold uppercase tracking-wider text-red-800/75">
        {title}
      </div>
      {children}
    </div>
  );
}

// ─── Tree visualization ──────────────────────────────────────────────────────

function CollapsibleTree({
  open,
  onToggle,
  count,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  count: number;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-xl border border-black/8 bg-white shadow-sm">
      <button
        type="button"
        onClick={onToggle}
        className="flex w-full items-center justify-between rounded-t-xl px-4 py-2 text-left hover:bg-[#f7f9f8]"
      >
        <h5 className="text-xs font-semibold uppercase tracking-wider text-foreground/40">
          Question tree{" "}
          <span className="ml-1 rounded-full bg-foreground/5 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/55">
            {count}
          </span>
          <span className="ml-2 font-normal normal-case text-foreground/45">
            — jump to test any question
          </span>
        </h5>
        <span className={`text-foreground/40 transition-transform ${open ? "rotate-90" : ""}`}>▸</span>
      </button>
      {open && <div className="border-t border-foreground/8 p-3">{children}</div>}
    </div>
  );
}

function TreeVisualization({
  items,
  trace,
  onJump,
  jumpingPathId,
  canJump,
}: {
  items: FlatItem[];
  trace: WalkTrace | null;
  onJump: (path: FlatItem["path"]) => void;
  jumpingPathId: string | null;
  canJump: boolean;
}) {
  if (items.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-foreground/15 bg-[#f7f9f8] p-6 text-center text-sm text-foreground/55">
        No questions defined yet.
      </div>
    );
  }

  return (
    <div>
      <div className="mb-2 flex items-center justify-end gap-2 text-[10px] text-foreground/55">
        <LegendDot cls="bg-teal-200 border-teal-300" /> visited
        <LegendDot cls="bg-emerald-200 border-emerald-300" /> qualified
        <LegendDot cls="bg-red-200 border-red-300" /> rejected
        <LegendDot cls="bg-amber-200 border-amber-300" /> stops
        <LegendDot cls="bg-white border-foreground/15" /> not visited
      </div>

      <ul className="space-y-1">
        {items.map((item) => {
          const state = stateForQuestion(trace, item.question.id);
          const pathId = item.path.map((s) => `${s.questionId}:${s.branchId ?? ""}`).join(">");
          const isJumping = jumpingPathId === pathId;
          return (
            <li key={`${item.label}::${item.question.id}`} style={{ marginLeft: item.depth * 18 }}>
              <div className={`group flex items-start gap-2 rounded-lg border px-3 py-2 transition-colors ${NODE_STATE_CLS[state]}`}>
                <span className="shrink-0 rounded bg-black/5 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-foreground/60">
                  {item.label}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-foreground/90">{item.question.text}</p>
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {item.question.fieldIds.map((fid) => (
                      <span key={fid} className="rounded bg-foreground/5 px-1 py-0.5 font-mono text-[10px] text-foreground/55">
                        {fid}
                      </span>
                    ))}
                  </div>
                  {item.question.branches.filter((b) => b.outcome === "followups").map((b) => {
                    const bstate = stateForBranch(trace, item.question.id, b.id);
                    return (
                      <div
                        key={b.id}
                        className={`mt-1 flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] ${
                          bstate === "visited" ? "bg-teal-100 text-teal-900" : "text-foreground/40"
                        }`}
                      >
                        <span className="font-mono">↳ if {b.condition.fieldId} {b.condition.operator} {b.condition.value}</span>
                      </div>
                    );
                  })}
                  {item.question.branches.filter((b) => b.outcome === "reject").map((b) => {
                    const isTerminal =
                      trace?.terminal.kind === "rejected" &&
                      trace.terminal.questionId === item.question.id &&
                      trace.terminal.branchId === b.id;
                    return (
                      <div
                        key={b.id}
                        className={`mt-1 flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[11px] ${
                          isTerminal ? "bg-red-100 text-red-900 ring-1 ring-red-300" : "text-foreground/35"
                        }`}
                      >
                        <span className="font-mono">↳ reject if {b.condition.fieldId} {b.condition.operator} {b.condition.value}</span>
                        {isTerminal && <span className="ml-auto font-semibold">FIRED</span>}
                      </div>
                    );
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => onJump(item.path)}
                  disabled={!canJump || isJumping}
                  className="shrink-0 self-start rounded-md border border-teal-200 bg-white px-2 py-0.5 text-[10px] font-medium text-teal-700 transition-all hover:bg-teal-50 disabled:cursor-wait disabled:opacity-60"
                  title="Generate prior state and start the chat from this question"
                >
                  {isJumping ? "Jumping…" : "▶ Test from here"}
                </button>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

// ─── Small UI helpers ────────────────────────────────────────────────────────

function OutcomeChip({
  status,
  trace,
}: {
  status?: ChatState["sessionStatus"];
  trace: WalkTrace;
}) {
  // Live session status (from the chat API) trumps walker prediction.
  if (status === "rejected") return <Tag color="red">Rejected</Tag>;
  if (status === "qualified") return <Tag color="emerald">Qualified</Tag>;
  if (status === "completed") return <Tag color="emerald">Completed</Tag>;

  // No live session — predict from the walker against current answers.
  if (trace.terminal.kind === "qualified") return <Tag color="emerald">Would qualify</Tag>;
  if (trace.terminal.kind === "rejected") return <Tag color="red">Would reject</Tag>;
  if (trace.terminal.kind === "pending") return <Tag color="amber">Pending</Tag>;
  return null;
}

function SessionStatusChip({ status }: { status: string }) {
  const color =
    status === "rejected" ? "red" :
    status === "qualified" ? "emerald" :
    status === "completed" ? "emerald" :
    "amber";
  const label =
    status === "in_progress" ? "In progress" :
    status === "rejected" ? "Rejected" :
    status === "qualified" ? "Qualified" :
    status === "completed" ? "Completed" :
    status;
  return <Tag color={color as TagColor}>{label}</Tag>;
}

type TagColor = "teal" | "red" | "emerald" | "amber" | "violet" | "indigo";

function Tag({ color, children }: { color: TagColor; children: React.ReactNode }) {
  const cls: Record<TagColor, string> = {
    teal: "bg-teal-100 text-teal-800",
    red: "bg-red-100 text-red-800",
    emerald: "bg-emerald-100 text-emerald-800",
    amber: "bg-amber-100 text-amber-800",
    violet: "bg-violet-100 text-violet-800",
    indigo: "bg-indigo-100 text-indigo-800",
  };
  return <span className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${cls[color]}`}>{children}</span>;
}

function LegendDot({ cls }: { cls: string }) {
  return <span className={`inline-block h-2 w-2 rounded-full border ${cls}`} />;
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
