"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { checkSlugAvailable } from "@/app/actions";
import { createClient } from "@/lib/supabase/client";
import type { PropertyRecord, PropertyLinks, AiInstructions, PropertyVariable, PropertyStatus } from "@/lib/property";
import { DEFAULT_AI_INSTRUCTIONS, DEFAULT_LINKS, resolveAiInstructions } from "@/lib/property";
import { validatePublishableProperty, type PublishValidationIssue } from "@/lib/property-validation";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { Persona } from "@/lib/property";
import RulesSummary from "@/app/components/RulesSummary";
import FlowEditor from "@/app/components/FlowEditor";
import { PropertyEditorSkeleton } from "@/app/components/Skeleton";
import { DeleteFieldDialog } from "@/app/components/DeleteFieldDialog";
import { DeleteVariableDialog } from "@/app/components/DeleteVariableDialog";
import { ShareLinkModal } from "@/app/components/ShareLinkModal";
import { RuleProposalModal, type Proposal } from "@/app/components/RuleProposalModal";
import LandlordFieldsSection from "@/app/components/LandlordFieldsSection";
import VariablesSection from "@/app/components/VariablesSection";
import PropertyAgentChat from "@/app/components/PropertyAgentChat";
import AgentDebugPanel from "@/app/components/AgentDebugPanel";
import type { AgentDebugTrace } from "@/lib/agent-debug";
import PropertyTestLab from "@/app/components/PropertyTestLab";
import { generateId, labelToId, uniqueId } from "@/lib/id-utils";
import { isConditionValid } from "@/lib/rule-engine";
import {
  validateLandlordFieldId,
  validateLandlordFieldLabel,
  validateEnumOptions,
  NAME_FIELD,
} from "@/lib/landlord-field";

const MAIN_TABS = ["Details", "Questions", "Test"] as const;
const ADVANCED_TABS = ["Fields", "Variables", "Rules", "Links", "AI Behavior", "Debug"] as const;
type Tab = typeof MAIN_TABS[number] | typeof ADVANCED_TABS[number];

// ─── Main Page ──────────────────────────────────────────────────────

export default function PropertySetupPage() {
  const { id } = useParams<{ id: string }>();
  const supabase = createClient();

  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [fields, setFields] = useState<LandlordField[]>([]);
  const [questions, setQuestions] = useState<Question[]>([]);
  const [variables, setVariables] = useState<PropertyVariable[]>([]);
  const [links, setLinks] = useState<PropertyLinks>(DEFAULT_LINKS);
  const [aiInstructions, setAiInstructions] = useState<AiInstructions>(DEFAULT_AI_INSTRUCTIONS);
  const [agentMemory, setAgentMemory] = useState<string>("");
  const [testPersonas, setTestPersonas] = useState<Persona[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<Proposal | null>(null);
  const [proposalModalOpen, setProposalModalOpen] = useState(false);
  const [debugTrace, setDebugTrace] = useState<AgentDebugTrace | null>(null);
  const [status, setStatus] = useState<PropertyStatus>("draft");
  const [publishIssues, setPublishIssues] = useState<PublishValidationIssue[]>([]);
  const [externalFocus, setExternalFocus] = useState<{ id: string; target: { questionId?: string; branchId?: string } } | null>(null);
  const [slug, setSlug] = useState("");
  const [editSlugModalOpen, setEditSlugModalOpen] = useState(false);
  const [editSlugValue, setEditSlugValue] = useState("");
  const [editSlugPending, setEditSlugPending] = useState(false);
  const editSlugDialogRef = useRef<HTMLDialogElement>(null);
  
  const [shareModalOpen, setShareModalOpen] = useState(false);
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renamePending, setRenamePending] = useState(false);
  const renameDialogRef = useRef<HTMLDialogElement>(null);

  const [publishedStateStr, setPublishedStateStr] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<Tab>("Details");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [saving, setSaving] = useState(false);
  const [pageLoading, setPageLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [lastSavedRef] = useState(() => ({ current: "" }));
  const [showSaved, setShowSaved] = useState(false);
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedIndicatorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const serializedStateRef = useRef("");
  const hasLoadedRef = useRef(false);
  const lastValidFieldsRef = useRef<LandlordField[]>([]);
  const lastValidVariablesRef = useRef<PropertyVariable[]>([]);

  const [fieldDeleteIndex, setFieldDeleteIndex] = useState<number | null>(null);
  const [varDeleteIndex, setVarDeleteIndex] = useState<number | null>(null);

  const descRef = useRef<HTMLTextAreaElement>(null);


  // ── Load property ──
  useEffect(() => {
    async function load() {
      const propRes = await supabase
        .from("properties")
        .select("*")
        .eq("id", id)
        .single();

      if (propRes.error || !propRes.data) {
        setError("Property not found.");
        setPageLoading(false);
        return;
      }

      const p = propRes.data as PropertyRecord;
      setTitle(p.title);
      setStatus(p.status ?? "draft");
      setDescription(p.description);
      // Fields loaded from the DB are, by definition, already created — strip any
      // lingering `_isNew` flag so their name/id is locked (renaming would orphan
      // stored answers, which are keyed by field id).
      const loadedFields = ((p.fields as LandlordField[]) ?? []).map((f) => {
        const { _isNew, ...rest } = f as LandlordField & { _isNew?: boolean };
        void _isNew;
        return rest as LandlordField;
      });
      const hasNameField = loadedFields.some((f) => f.id === NAME_FIELD.id);
      const resolvedFields = hasNameField ? loadedFields : [NAME_FIELD, ...loadedFields];
      setFields(resolvedFields);
      lastValidFieldsRef.current = resolvedFields;
      setQuestions(((p.questions as Question[]) ?? []).map((q) => ({ ...q, branches: q.branches ?? [] })));
      const loadedVars = (p.variables as PropertyVariable[]) ?? [];
      setVariables(loadedVars);
      lastValidVariablesRef.current = loadedVars;
      setLinks({ ...DEFAULT_LINKS, ...(p.links as Partial<PropertyLinks>) });
      setAiInstructions(resolveAiInstructions(p.ai_instructions));
      const loadedMemory = typeof p.agent_memory === "string" ? p.agent_memory : "";
      setAgentMemory(loadedMemory);
      setTestPersonas((p.test_personas as Persona[]) ?? []);
      setSlug(p.slug || id);

      lastSavedRef.current = JSON.stringify({
        title: p.title, description: p.description,
        status: p.status ?? "draft",
        fields: (p.fields as LandlordField[]) ?? [],
        questions: ((p.questions as Question[]) ?? []).map((q) => ({ ...q, branches: q.branches ?? [] })),
        variables: (p.variables as PropertyVariable[]) ?? [],
        links: { ...DEFAULT_LINKS, ...(p.links as Partial<PropertyLinks>) },
        aiInstructions: resolveAiInstructions(p.ai_instructions),
        agentMemory: loadedMemory,
        testPersonas: (p.test_personas as Persona[]) ?? [],
      });
      setPublishedStateStr(p.published_state ? JSON.stringify(p.published_state) : null);
      hasLoadedRef.current = true;
      setPageLoading(false);
    }
    void load();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── Dirty tracking ──
  useEffect(() => {
    if (pageLoading) return;
    const current = JSON.stringify({ title, status, description, fields, questions, variables, links, aiInstructions, agentMemory, testPersonas });
    setDirty(current !== lastSavedRef.current);
  }, [title, status, description, fields, questions, variables, links, aiInstructions, agentMemory, testPersonas, pageLoading, lastSavedRef]);

  useEffect(() => {
    function onBeforeUnload(e: BeforeUnloadEvent) {
      if (dirty) { e.preventDefault(); }
    }
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  useEffect(() => {
    const el = renameDialogRef.current;
    if (!el) return;
    if (renameModalOpen && !el.open) {
      setRenameValue(title);
      el.showModal();
    } else if (!renameModalOpen && el.open) {
      el.close();
    }
  }, [renameModalOpen, title]);

  async function handleRenameSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!renameValue.trim() || renameValue.trim() === title) {
      setRenameModalOpen(false);
      return;
    }
    setRenamePending(true);
    const res = await save({ title: renameValue.trim() });
    setRenamePending(false);
    if (!res?.error) {
      setRenameModalOpen(false);
    }
  }

  useEffect(() => {
    const el = editSlugDialogRef.current;
    if (!el) return;
    if (editSlugModalOpen && !el.open) {
      setEditSlugValue(slug);
      el.showModal();
    } else if (!editSlugModalOpen && el.open) {
      el.close();
    }
  }, [editSlugModalOpen, slug]);

  async function handleEditSlugSubmit(e: React.FormEvent) {
    e.preventDefault();
    const newSlug = editSlugValue.trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/(^-|-$)/g, "");
    if (!newSlug || newSlug === slug) {
      setEditSlugModalOpen(false);
      return;
    }
    setEditSlugPending(true);
    const slugCheck = await checkSlugAvailable(newSlug, id);
    if (!slugCheck.ok) {
      toast.error("Couldn't check link availability. Please try again.");
      setEditSlugPending(false);
      return;
    }
    if (!slugCheck.available) {
      toast.error("This link is already taken. Please choose another one.");
      setEditSlugPending(false);
      return;
    }
    const res = await save({ slug: newSlug });
    setEditSlugPending(false);
    if (!res?.error) {
      setSlug(newSlug);
      setEditSlugModalOpen(false);
      toast.success("Sharing link updated");
    }
  }

  // ── Save ──
  const save = useCallback(
    async (overrides?: Partial<PropertyRecord>) => {
      setSaving(true);
      
      const titleToSave = overrides?.title !== undefined ? overrides.title : title;
      const newTitle = titleToSave.trim() || "New Property";
      const newStatus = overrides?.status ?? status;

      const { error } = await supabase
        .from("properties")
        .update({
          title: newTitle,
          status: newStatus,
          description: description.trim(),
          fields,
          questions,
          variables,
          links,
          ai_instructions: aiInstructions,
          agent_memory: agentMemory,
          test_personas: testPersonas,
          updated_at: new Date().toISOString(),
          ...overrides,
        })
        .eq("id", id);
      setSaving(false);
      if (error) { 
        console.error("[save]", error); 
        if (error.code === '23505') {
            toast.error("A property with this name already exists. Please choose a unique name.");
        } else {
            toast.error("Failed to save"); 
        }
        return { error };
      }
      else {
        if (overrides?.title !== undefined) {
          setTitle(newTitle);
        }
        setStatus(newStatus);
        lastSavedRef.current = JSON.stringify({ title: newTitle, status: newStatus, description, fields, questions, variables, links, aiInstructions, agentMemory, testPersonas });
        setDirty(false);
        if (savedIndicatorTimerRef.current) clearTimeout(savedIndicatorTimerRef.current);
        setShowSaved(true);
        savedIndicatorTimerRef.current = setTimeout(() => {
          setShowSaved(false);
          savedIndicatorTimerRef.current = null;
        }, 2000);
        if (overrides && 'published_state' in overrides) {
          setPublishedStateStr(overrides.published_state ? JSON.stringify(overrides.published_state) : null);
        }
        return { error: null };
      }
    },
    [id, title, status, description, fields, questions, variables, links, aiInstructions, agentMemory, testPersonas, supabase, lastSavedRef],
  );

  function cancelAutosaveTimer() {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }

  const flushSave = useCallback(async () => {
    cancelAutosaveTimer();
    if (!hasLoadedRef.current) return;
    if (serializedStateRef.current === lastSavedRef.current) return;
    await save();
  }, [save, lastSavedRef]);

  serializedStateRef.current = JSON.stringify({
    title, status, description, fields, questions, variables, links, aiInstructions, agentMemory, testPersonas,
  });

  // Debounced autosave (2s after last edit while dirty)
  useEffect(() => {
    if (!hasLoadedRef.current) return;
    if (pageLoading) return;
    if (!dirty) return;
    if (saving) return;
    cancelAutosaveTimer();
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      void save();
    }, 2000);
    return () => {
      cancelAutosaveTimer();
    };
  }, [
    title,
    status,
    description,
    fields,
    questions,
    variables,
    links,
    aiInstructions,
    agentMemory,
    testPersonas,
    pageLoading,
    dirty,
    saving,
    save,
  ]);

  // Flush pending changes on unmount (e.g. client navigation away)
  // Uses a direct supabase call instead of save() to avoid state updates on an unmounted component.
  useEffect(() => {
    return () => {
      if (savedIndicatorTimerRef.current) {
        clearTimeout(savedIndicatorTimerRef.current);
        savedIndicatorTimerRef.current = null;
      }
      if (!hasLoadedRef.current) return;
      if (serializedStateRef.current === lastSavedRef.current) return;
      try {
        const state = JSON.parse(serializedStateRef.current);
        const finalTitle = (state.title ?? "").trim() || "New Property";
        void supabase
          .from("properties")
          .update({
            title: finalTitle,
            status: state.status,
            description: (state.description ?? "").trim(),
            fields: state.fields,
            questions: state.questions,
            variables: state.variables,
            links: state.links,
            ai_instructions: state.aiInstructions,
            agent_memory: state.agentMemory,
            test_personas: state.testPersonas,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id)
          .then(({ error }) => { if (error) console.error("[unmount-save]", error.message ?? error); });
      } catch { /* serialization error — skip */ }
    };
  }, [id, supabase]); // eslint-disable-line react-hooks/exhaustive-deps

  async function publishProperty() {
    const issues = validatePublishableProperty({ fields, questions, variables });
    setPublishIssues(issues);
    if (issues.length > 0) {
      toast.error(`Fix ${issues.length} issue${issues.length === 1 ? "" : "s"} before publishing`);
      return;
    }
    const res = await save({ 
      status: "published",
      published_state: {
        title,
        description,
        fields,
        questions,
        links,
        ai_instructions: aiInstructions,
        variables,
      } as any
    });
    if (!res?.error) {
      toast.success("Property published");
    }
  }

  async function unpublishProperty() {
    const res = await save({ status: "draft", published_state: null } as any);
    if (!res?.error) {
      toast.success("Property moved to drafts");
    }
  }


  function getAllQuestionTexts(qs: Question[]): string[] {
    const texts: string[] = [];
    for (const q of qs) {
      texts.push(q.text);
      for (const b of q.branches) {
        texts.push(...getAllQuestionTexts(b.subQuestions));
      }
    }
    return texts;
  }

  function applyProposal(ruleProposal: Proposal) {
    if (!ruleProposal) return;

    // Compute the future question tree (post-proposal), then collect what fields/variables
    // it still references. Field/variable deletion requests are only honored when their
    // ids do NOT appear in this set.
    const futureQuestions: Question[] = (() => {
      const deleteSet = new Set(ruleProposal.deletedQuestionIds);
      const proposedById = new Map(ruleProposal.proposedQuestions.map((q) => [q.id, q]));
      const walked = (function walk(qs: Question[]): Question[] {
        const out: Question[] = [];
        for (const q of qs) {
          if (deleteSet.has(q.id)) continue;
          const replacement = proposedById.get(q.id);
          if (replacement) {
            // Explicit branches array (incl. empty) REPLACES; undefined PRESERVES.
            const branches = replacement.branches !== undefined
              ? replacement.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions ?? []) }))
              : q.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions) }));
            out.push({ ...q, text: replacement.text, fieldIds: replacement.fieldIds, branches });
          } else {
            out.push({ ...q, branches: q.branches.map((b) => ({ ...b, subQuestions: walk(b.subQuestions) })) });
          }
        }
        return out;
      })(questions);
      const existingIds = new Set<string>();
      (function collect(qs: Question[]) { for (const q of qs) { existingIds.add(q.id); for (const b of q.branches) collect(b.subQuestions); } })(questions);
      for (const pq of ruleProposal.proposedQuestions) {
        if (!existingIds.has(pq.id) && !deleteSet.has(pq.id)) walked.push({ ...pq, branches: pq.branches ?? [] });
      }
      return walked;
    })();

    const refdFields = new Set<string>();
    const refdVars = new Set<string>();
    const VAR_RE = /\{\{([a-z][a-z0-9_]*)/g;
    (function scan(qs: Question[]) {
      for (const q of qs) {
        for (const fid of q.fieldIds) refdFields.add(fid);
        for (const m of q.text.matchAll(VAR_RE)) refdVars.add(m[1]);
        for (const b of q.branches) {
          refdFields.add(b.condition.fieldId);
          for (const m of String(b.condition.value).matchAll(VAR_RE)) refdVars.add(m[1]);
          scan(b.subQuestions);
        }
      }
    })(futureQuestions);

    const blockedFieldDeletes = ruleProposal.deletedFieldIds.filter((id) => refdFields.has(id));
    const blockedVarDeletes = ruleProposal.deletedVariableIds.filter((id) => refdVars.has(id));
    const safelyDeletedFields = new Set(ruleProposal.deletedFieldIds.filter((id) => !refdFields.has(id)));
    const safelyDeletedVars = new Set(ruleProposal.deletedVariableIds.filter((id) => !refdVars.has(id)));

    // 1. Add new fields — skip any with invalid/duplicate IDs or labels
    if (ruleProposal.newFields.length > 0) {
      setFields((prev) => {
        const existingIds = new Set(prev.map((f) => f.id));
        const existingLabels = new Set(prev.map((f) => f.label.toLowerCase()));
        const validNew = ruleProposal.newFields.filter((f) => {
          if (!f.id || validateLandlordFieldId(f.id)) return false;
          if (!f.label || validateLandlordFieldLabel(f.label)) return false;
          if (existingIds.has(f.id)) return false;
          if (existingLabels.has(f.label.toLowerCase())) return false;
          if (f.value_kind === "enum" && validateEnumOptions(f.options)) return false;
          return true;
        });
        return [...prev, ...validNew.map((f) => ({ ...f, _isNew: true, _clientId: generateId() }) as unknown as LandlordField)];
      });
    }

    // 1b. Field updates — only enum option additions are supported. Merge + dedupe.
    if (ruleProposal.fieldUpdates && ruleProposal.fieldUpdates.length > 0) {
      setFields((prev) => {
        const updatesById = new Map(ruleProposal.fieldUpdates.map((u) => [u.id, u.addOptions]));
        return prev.map((f) => {
          const adds = updatesById.get(f.id);
          if (!adds || f.value_kind !== "enum") return f;
          const existingLower = new Set((f.options ?? []).map((o) => o.toLowerCase()));
          const merged = [...(f.options ?? [])];
          for (const a of adds) {
            if (!existingLower.has(a.toLowerCase())) {
              merged.push(a);
              existingLower.add(a.toLowerCase());
            }
          }
          return { ...f, options: merged };
        });
      });
    }

    // 1c. Field deletions — only those with no remaining references (already filtered above)
    if (safelyDeletedFields.size > 0) {
      setFields((prev) => prev.filter((f) => !f.id || !safelyDeletedFields.has(f.id)));
    }

    // 2. Delete questions (recursively) -> upsert -> renumber
    if (ruleProposal.proposedQuestions.length > 0 || ruleProposal.deletedQuestionIds.length > 0) {
      setQuestions((prev) => {
        const deleteSet = new Set(ruleProposal.deletedQuestionIds);

        function deleteFromTree(qs: Question[]): Question[] {
          return qs
            .filter((q) => !deleteSet.has(q.id))
            .map((q) => ({
              ...q,
              branches: q.branches.map((b) => ({
                ...b,
                subQuestions: deleteFromTree(b.subQuestions),
              })),
            }));
        }

        let next = deleteSet.size > 0 ? deleteFromTree(prev) : [...prev];

        // Upsert: update existing questions, preserving branches unless AI provides new ones
        const newQs: Question[] = [];
        for (const pq of ruleProposal.proposedQuestions) {
          const idx = next.findIndex((q) => q.id === pq.id);
          if (idx >= 0) {
            next[idx] = {
              ...next[idx],
              text: pq.text,
              fieldIds: pq.fieldIds,
              branches: pq.branches !== undefined ? pq.branches : next[idx].branches,
            };
          } else {
            newQs.push({ ...pq, branches: pq.branches ?? [] });
          }
        }

        if (newQs.length > 0) next = [...next, ...newQs];
        return next.map((q, i) => ({ ...q, sort_order: i }));
      });
    }

    // 3. Variables — merge: keep existing referenced ones the AI omitted, upsert the rest, then apply explicit deletions
    if (Array.isArray(ruleProposal.variables) || safelyDeletedVars.size > 0) {
      setVariables((prev) => {
        let next: PropertyVariable[];
        if (Array.isArray(ruleProposal.variables)) {
          const allTexts = getAllQuestionTexts(questions);
          const proposalKeys = new Set(ruleProposal.variables!.map((v) => v.id));
          const protected_ = prev.filter((v) => {
            if (proposalKeys.has(v.id)) return false;
            return allTexts.some((t) => t.includes(`{{${v.id}}}`));
          });
          next = [...protected_, ...ruleProposal.variables!];
        } else {
          next = [...prev];
        }
        if (safelyDeletedVars.size > 0) {
          next = next.filter((v) => !safelyDeletedVars.has(v.id));
        }
        return next;
      });
    }

    // 5. Links
    if (ruleProposal.links) {
      setLinks((prev) => ({ ...prev, ...ruleProposal.links }));
    }

    // 6. AI instructions — sanitize numeric fields before applying
    if (ruleProposal.aiInstructions) {
      const ai = { ...ruleProposal.aiInstructions };
      if (typeof ai.offTopicLimit === "number") {
        ai.offTopicLimit = Math.max(0, Math.round(ai.offTopicLimit));
      } else {
        delete ai.offTopicLimit;
      }
      if (typeof ai.qualifiedFollowUps === "number") {
        ai.qualifiedFollowUps = Math.max(0, Math.round(ai.qualifiedFollowUps));
      } else {
        delete ai.qualifiedFollowUps;
      }
      setAiInstructions((prev) => ({ ...prev, ...ai }));
    }

    const parts: string[] = [];
    const fc = ruleProposal.newFields.length;
    const uc = ruleProposal.fieldUpdates?.length ?? 0;
    const fd = safelyDeletedFields.size;
    const vd = safelyDeletedVars.size;
    const qc = ruleProposal.proposedQuestions.length + ruleProposal.deletedQuestionIds.length;
    if (fc > 0) parts.push(`${fc} field(s)`);
    if (uc > 0) parts.push(`${uc} field update(s)`);
    if (fd > 0) parts.push(`${fd} field deletion(s)`);
    if (vd > 0) parts.push(`${vd} variable deletion(s)`);
    if (qc > 0) parts.push(`${qc} question(s)`);
    toast.success(`Applied ${parts.join(" + ") || "changes"}`);
    if (blockedFieldDeletes.length > 0) {
      toast.warning(`Skipped ${blockedFieldDeletes.length} field deletion(s) — still referenced: ${blockedFieldDeletes.join(", ")}`);
    }
    if (blockedVarDeletes.length > 0) {
      toast.warning(`Skipped ${blockedVarDeletes.length} variable deletion(s) — still referenced: ${blockedVarDeletes.join(", ")}`);
    }
  }

  // ── Field helpers ──
  function requestDeleteField(index: number) {
    const field = fields[index];
    if (!field.id) {
      setFields((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    const qs = questions.filter((q) => q.fieldIds.includes(field.id));
    if (qs.length === 0) {
      setFields((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    setFieldDeleteIndex(index);
  }

  type Branch = import("@/lib/question").Branch;

  function stripBranches(branches: Branch[], shouldRemove: (b: Branch) => boolean): Branch[] {
    return branches
      .filter((b) => !shouldRemove(b))
      .map((b) => ({ ...b, subQuestions: b.subQuestions.map((sq) => ({ ...sq, branches: stripBranches(sq.branches, shouldRemove) })) }));
  }

  function confirmDeleteField() {
    if (fieldDeleteIndex === null) return;
    const index = fieldDeleteIndex;
    const field = fields[index];
    setFieldDeleteIndex(null);
    if (!field?.id) {
      setFields((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    const fid = field.id;
    setQuestions((prev) => {
      const next = prev
        .map((q) => ({
          ...q,
          fieldIds: q.fieldIds.filter((x) => x !== fid),
          branches: stripBranches(q.branches, (b) => b.condition.fieldId === fid),
        }))
        .filter((q) => q.fieldIds.length > 0);
      return next.map((q, i) => ({ ...q, sort_order: i }));
    });
    setFields((prev) => prev.filter((_, i) => i !== index));
  }

  function cascadeInvalidBranches(
    updatedFields: import("@/lib/landlord-field").LandlordField[],
    updatedVars: import("@/lib/property").PropertyVariable[],
  ) {
    const nextQuestions = questions.map((q) => ({
      ...q,
      branches: stripBranches(q.branches, (b) => !isConditionValid(b.condition, updatedFields, updatedVars)),
    }));
    const removedAny = nextQuestions.some((q, i) => q.branches.length !== questions[i].branches.length);
    setQuestions(nextQuestions);
    if (removedAny) toast.warning("Some branch conditions were removed — both sides of a condition must be the same type.");
  }

  function renameVariableToken(
    qs: import("@/lib/question").Question[],
    oldId: string,
    newId: string,
  ): import("@/lib/question").Question[] {
    const from = `{{${oldId}}}`;
    const to = `{{${newId}}}`;
    const swap = (s: string) => s.split(from).join(to);
    return qs.map((q) => ({
      ...q,
      text: swap(q.text),
      branches: q.branches.map((b) => ({
        ...b,
        condition: { ...b.condition, value: swap(b.condition.value) },
        subQuestions: renameVariableToken(b.subQuestions, oldId, newId),
      })),
    }));
  }

  function handleFieldsChange(updatedFields: import("@/lib/landlord-field").LandlordField[]) {
    if (updatedFields.every(f => f.label.trim())) {
      lastValidFieldsRef.current = updatedFields;
    }
    cascadeInvalidBranches(updatedFields, variables);
    setFields(updatedFields);
  }

  function handleVariablesChange(updatedVars: import("@/lib/property").PropertyVariable[]) {
    if (updatedVars.every(v => v.label.trim())) {
      lastValidVariablesRef.current = updatedVars;
    }
    // When a variable is renamed (its id changes), cascade the new {{id}} token
    // across every place it's referenced: question text and branch conditions.
    if (updatedVars.length === variables.length) {
      let nextQuestions = questions;
      for (let i = 0; i < updatedVars.length; i++) {
        const oldId = variables[i].id;
        const newId = updatedVars[i].id;
        if (oldId && newId && oldId !== newId) {
          nextQuestions = renameVariableToken(nextQuestions, oldId, newId);
        }
      }
      if (nextQuestions !== questions) setQuestions(nextQuestions);
    }
    cascadeInvalidBranches(fields, updatedVars);
    setVariables(updatedVars);
  }

  function getQuestionsWithVarInText(token: string): import("@/lib/question").Question[] {
    const result: import("@/lib/question").Question[] = [];
    function traverse(qs: import("@/lib/question").Question[]) {
      for (const q of qs) {
        if (q.text.includes(token)) result.push(q);
        for (const b of q.branches) traverse(b.subQuestions);
      }
    }
    traverse(questions);
    return result;
  }

  function getQuestionsWithVarInCondition(token: string): import("@/lib/question").Question[] {
    const result: import("@/lib/question").Question[] = [];
    function traverse(qs: import("@/lib/question").Question[]) {
      for (const q of qs) {
        if (q.branches.some((b) => b.condition.value.includes(token))) result.push(q);
        for (const b of q.branches) traverse(b.subQuestions);
      }
    }
    traverse(questions);
    return result;
  }

  function requestDeleteVariable(index: number) {
    const variable = variables[index];
    if (!variable.id) {
      setVariables((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    const token = `{{${variable.id}}}`;
    const hasRefs = getQuestionsWithVarInText(token).length > 0 || getQuestionsWithVarInCondition(token).length > 0;
    if (!hasRefs) {
      setVariables((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    setVarDeleteIndex(index);
  }

  function confirmDeleteVariable() {
    if (varDeleteIndex === null) return;
    const variable = variables[varDeleteIndex];
    setVarDeleteIndex(null);
    if (!variable?.id) {
      setVariables((prev) => prev.filter((_, i) => i !== varDeleteIndex));
      return;
    }
    const token = `{{${variable.id}}}`;
    const nextVars = variables.filter((_, i) => i !== varDeleteIndex);

    function processQuestions(qs: import("@/lib/question").Question[]): import("@/lib/question").Question[] {
      return qs.map((q) => ({
        ...q,
        text: q.text.split(token).join("").replace(/\s+/g, " ").replace(/\s+([.,!?])/g, "$1").trim(),
        branches: q.branches
          .filter((b) => !b.condition.value.includes(token))
          .map((b) => ({ ...b, subQuestions: processQuestions(b.subQuestions) })),
      }));
    }

    const nextQuestions = processQuestions(questions);
    const removedAny = questions.some((q, i) => q.branches.length !== nextQuestions[i].branches.length);
    setQuestions(nextQuestions);
    if (removedAny) toast.warning("Some branch conditions were removed because they referenced the deleted variable.");
    setVariables(nextVars);
  }

  // ── Rendering ──

  if (pageLoading) return <PropertyEditorSkeleton />;
  if (error) {
    return (
      <div className="flex items-center justify-center py-32">
        <p className="text-sm text-red-600">{error}</p>
      </div>
    );
  }

  const isNew = !description.trim() && fields.length === 0 && questions.length === 0;

  const currentStateStr = JSON.stringify({
    title, description, fields, questions, links, ai_instructions: aiInstructions, variables
  });
  const hasDraftChanges = status === "draft" || (publishedStateStr !== currentStateStr);

  return (
    <>
      {/* ── Sticky sub-header ─────────────────────────────────────────── */}
      <div className="sticky top-0 z-10 border-b border-black/8 bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <Link href="/" className="shrink-0 text-[#1a2e2a]/45 transition-colors hover:text-[#1a2e2a]">
              Properties
            </Link>
            <span className="text-[#1a2e2a]/20">/</span>
            <span className="truncate font-medium text-[#1a2e2a]">
              {title || "Untitled"}
            </span>
            <span className={`ml-2 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
              status === "published" ? "bg-teal-100 text-teal-800" : "bg-amber-100 text-amber-800"
            }`}>
              {status}
            </span>
            {hasDraftChanges && status === "published" && (
              <span className="ml-1 text-[11px] font-medium text-amber-600">
                Unpublished edits
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-3">
            <span
              className="text-[11px] text-[#1a2e2a]/40 tabular-nums mr-2"
              aria-live="polite"
            >
              {saving
                ? "Saving…"
                : showSaved && !dirty
                  ? "Saved"
                  : dirty
                    ? "Unsaved"
                    : ""}
            </span>
            <button
              type="button"
              onClick={async () => {
                const issues = validatePublishableProperty({ fields, questions, variables });
                setPublishIssues(issues);
                if (issues.length > 0) {
                  toast.error(`Fix ${issues.length} issue${issues.length === 1 ? "" : "s"} before previewing`);
                  return;
                }
                await flushSave();
                window.open(`/chat/${slug}?preview=1`, "_blank");
              }}
              className="rounded-lg px-3 py-1.5 text-xs font-medium text-[#1a2e2a]/60 transition-colors hover:bg-black/5 hover:text-[#1a2e2a]"
            >
              Preview draft
            </button>

            <button
              type="button"
              onClick={() => {
                if (status !== "published") {
                  toast.error("Publish this property before sharing the live link");
                  return;
                }
                setShareModalOpen(true);
              }}
              className="flex items-center gap-1.5 rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium text-[#1a2e2a]/70 transition-colors hover:bg-[#f7f9f8] hover:text-[#1a2e2a]"
            >
              <svg width="12" height="12" viewBox="0 0 14 14" fill="none" aria-hidden>
                <path d="M10.5 5h-1a2 2 0 0 0-2 2v0a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v0a2 2 0 0 0-2-2ZM4.5 5h-1a2 2 0 0 0-2 2v0a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v0a2 2 0 0 0-2-2ZM5 7h4" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
              </svg>
              Copy link
            </button>

            {status === "published" && (
              <button
                type="button"
                onClick={() => void unpublishProperty()}
                className="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium text-[#1a2e2a]/55 transition-colors hover:bg-[#f7f9f8] hover:text-[#1a2e2a]"
              >
                Unpublish
              </button>
            )}
            {hasDraftChanges && (
              <button
                type="button"
                onClick={() => void publishProperty()}
                className="rounded-lg bg-teal-700 px-3 py-1.5 text-xs font-medium text-white transition-opacity hover:opacity-90"
              >
                Publish changes
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ── Content ───────────────────────────────────────────────────── */}
      <div className="mx-auto max-w-5xl space-y-6 px-6 py-8">

        {/* Onboarding guide */}
        {isNew && (
          <section className="rounded-xl border border-teal-200 bg-teal-50/60 p-5">
            <h2 className="text-sm font-semibold text-teal-900">Quick setup</h2>
            <ol className="mt-2 space-y-1.5 text-sm text-teal-800/70">
              <li className="flex gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-teal-700 text-[10px] font-bold text-white">1</span>
                Name your property and paste the listing description below
              </li>
              <li className="flex gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-teal-700 text-[10px] font-bold text-white">2</span>
                Define <strong>fields</strong> (data to collect), then create <strong>questions</strong> linked to those fields
              </li>
              <li className="flex gap-2">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-teal-700 text-[10px] font-bold text-white">3</span>
                Add <strong>reject branches</strong> to your questions, then <strong>Share link</strong> with applicants
              </li>
            </ol>
          </section>
        )}

        {publishIssues.length > 0 && (
          <section className="rounded-xl border border-amber-200 bg-amber-50/80 p-5">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-amber-950">Before publishing</h2>
                <ul className="mt-2 space-y-1">
                  {publishIssues.slice(0, 8).map((issue, index) => {
                    const hasTarget = issue.section === "questions" && issue.target?.questionId;
                    return (
                      <li key={`${issue.section}-${index}`}>
                        <button
                          type="button"
                          onClick={() => {
                            if (issue.section === "fields") {
                              setActiveTab("Fields");
                            } else if (issue.section === "variables") {
                              setActiveTab("Variables");
                            } else if (hasTarget) {
                              setActiveTab("Questions");
                              setExternalFocus({ id: `${issue.target!.questionId}-${index}`, target: issue.target! });
                            }
                          }}
                          className="group flex items-baseline gap-2 text-left text-sm text-amber-900/75 hover:text-amber-950"
                        >
                          <span className="shrink-0 rounded bg-amber-200/60 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-amber-900 group-hover:bg-amber-300/60">
                            {issue.label}
                          </span>
                          <span className={hasTarget ? "underline-offset-2 group-hover:underline" : ""}>{issue.message}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {publishIssues.length > 8 && (
                  <p className="mt-2 text-xs text-amber-900/60">
                    {publishIssues.length - 8} more issue{publishIssues.length - 8 === 1 ? "" : "s"} remaining.
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setPublishIssues([])}
                className="shrink-0 text-xs font-medium text-amber-900/60 hover:text-amber-950"
              >
                Dismiss
              </button>
            </div>
          </section>
        )}

        {/* Configuration card */}
        <section className="rounded-xl border border-black/8 bg-white shadow-sm">
          {/* Tab bar */}
          <div className="flex gap-1 border-b border-black/5 px-6 pt-1">
            {MAIN_TABS.map((tab) => {
              const count = tab === "Questions" ? questions.length : 0;
              return (
                <button
                  key={tab}
                  type="button"
                  onClick={() => {
                    if (tab === activeTab) return;
                    if (activeTab === "Fields" && fields.some(f => !f.label.trim())) {
                      const lastValid = lastValidFieldsRef.current;
                      const validIds = new Set(lastValid.map(f => f.id));
                      setFields(fields
                        .filter(f => f.label.trim() || validIds.has(f.id))
                        .map(f => !f.label.trim() ? (lastValid.find(s => s.id === f.id) ?? f) : f)
                      );
                    }
                    if (activeTab === "Variables" && variables.some(v => !v.label.trim())) {
                      const lastValid = lastValidVariablesRef.current;
                      const validIds = new Set(lastValid.map(v => v.id));
                      setVariables(variables
                        .filter(v => v.label.trim() || validIds.has(v.id))
                        .map(v => !v.label.trim() ? (lastValid.find(s => s.id === v.id) ?? v) : v)
                      );
                    }
                    setActiveTab(tab);
                  }}
                  className={`px-3 py-3 text-sm font-medium transition-colors ${activeTab === tab
                    ? "border-b-2 border-teal-700 text-teal-700"
                    : "text-foreground/60 hover:text-foreground/70"
                    }`}
                >
                  {tab}
                  {count > 0 && (
                    <span className={`ml-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${activeTab === tab ? "bg-teal-100 text-teal-700" : "bg-foreground/8 text-foreground/40"}`}>
                      {count}
                    </span>
                  )}
                </button>
              );
            })}

            <div 
              className="relative" 
              onMouseLeave={() => {
                advancedTimerRef.current = setTimeout(() => setAdvancedOpen(false), 200);
              }}
              onMouseEnter={() => {
                if (advancedTimerRef.current) clearTimeout(advancedTimerRef.current);
                setAdvancedOpen(true);
              }}
            >
              <button
                type="button"
                onClick={() => setAdvancedOpen(!advancedOpen)}
                className={`px-3 py-3 text-sm font-medium transition-colors ${ADVANCED_TABS.includes(activeTab as any) ? "border-b-2 border-teal-700 text-teal-700" : "text-foreground/60 hover:text-foreground/70"}`}
              >
                Advanced {ADVANCED_TABS.includes(activeTab as any) && `(${activeTab})`}
              </button>
              {advancedOpen && (
                <div className="absolute top-full left-0 z-50 w-48 mt-1 rounded-xl border border-black/10 bg-white shadow-lg overflow-hidden py-1">
                  {ADVANCED_TABS.map(tab => {
                    const count = tab === "Fields" ? fields.length : tab === "Variables" ? variables.length : 0;
                    return (
                      <button 
                        key={tab} 
                        type="button"
                        onClick={() => { 
                          if (tab === activeTab) return;
                          if (activeTab === "Fields" && fields.some(f => !f.label.trim())) {
                            const lastValid = lastValidFieldsRef.current;
                            const validIds = new Set(lastValid.map(f => f.id));
                            setFields(fields
                              .filter(f => f.label.trim() || validIds.has(f.id))
                              .map(f => !f.label.trim() ? (lastValid.find(s => s.id === f.id) ?? f) : f)
                            );
                          }
                          if (activeTab === "Variables" && variables.some(v => !v.label.trim())) {
                            const lastValid = lastValidVariablesRef.current;
                            const validIds = new Set(lastValid.map(v => v.id));
                            setVariables(variables
                              .filter(v => v.label.trim() || validIds.has(v.id))
                              .map(v => !v.label.trim() ? (lastValid.find(s => s.id === v.id) ?? v) : v)
                            );
                          }
                          setActiveTab(tab); 
                          setAdvancedOpen(false); 
                        }} 
                        className={`block w-full text-left px-4 py-2 text-sm transition-colors ${activeTab === tab ? "bg-teal-50 text-teal-800 font-semibold" : "text-foreground/70 hover:bg-black/5"}`}
                      >
                        <span className="flex items-center justify-between">
                          <span>{tab}</span>
                          {count > 0 && (
                            <span className={`ml-1 rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${activeTab === tab ? "bg-teal-200/50 text-teal-800" : "bg-black/5 text-foreground/50"}`}>
                              {count}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="p-6">
            {/* ── Details Tab ── */}
            {activeTab === "Details" && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-medium text-foreground/80">Property details</h3>
                  <p className="text-xs text-foreground/60">
                    Set the title and provide a detailed description of the property. This description is used by the AI to answer applicant questions.
                  </p>
                </div>
                <div className="flex items-center gap-4 w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-4 py-2.5">
                  <div className="text-base font-semibold text-foreground flex-1 truncate">
                    {title || "Untitled"}
                  </div>
                  <button
                    type="button"
                    onClick={() => setRenameModalOpen(true)}
                    className="shrink-0 rounded-md border border-black/10 bg-white px-3 py-1 text-xs font-medium text-[#1a2e2a]/70 shadow-sm transition-colors hover:bg-black/5 hover:text-[#1a2e2a]"
                  >
                    Rename
                  </button>
                </div>
                <div className="flex items-center gap-4 w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-4 py-2.5">
                  <div className="flex flex-col flex-1 truncate">
                    <span className="text-[10px] uppercase font-semibold text-foreground/50 tracking-wider">Share Link</span>
                    <span className="text-sm text-teal-800 truncate">smart-tenant-chat.online/chat/{slug}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditSlugModalOpen(true)}
                    className="shrink-0 rounded-md border border-black/10 bg-white px-3 py-1 text-xs font-medium text-[#1a2e2a]/70 shadow-sm transition-colors hover:bg-black/5 hover:text-[#1a2e2a]"
                  >
                    Edit link
                  </button>
                </div>
                <textarea
                  ref={descRef}
                  placeholder="Describe your property — rent, rules, requirements, pet policy, lease length, etc."
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="min-h-[560px] w-full resize-none overflow-y-auto rounded-lg border border-foreground/10 bg-[#f7f9f8] px-4 py-3 text-sm text-foreground placeholder:text-foreground/70 focus:border-teal-700/60 focus:bg-white focus:outline-none focus:ring-2 focus:ring-teal-700/20"
                />
              </div>
            )}

            {/* ── Fields Tab ── */}
            {activeTab === "Fields" && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-medium text-foreground/80">Data schema</h3>
                  <p className="text-xs text-foreground/60">
                    Define fields to store applicant answers (used by questions and reject branches).
                  </p>
                </div>

                <LandlordFieldsSection
                  fields={fields}
                  onChange={handleFieldsChange}
                  onBeforeDelete={(field, index) => {
                    requestDeleteField(index);
                    return false;
                  }}
                />
              </div>
            )}

            {/* ── Questions Tab ── */}
            {activeTab === "Questions" && (
              <div className="relative space-y-4">
                <FlowEditor
                  questions={questions}
                  fields={fields}
                  customVariables={variables}
                  aiInstructions={aiInstructions}
                  onChange={setQuestions}
                  externalFocus={externalFocus}
                  onCreateField={(label) => {
                    const finalLabel = label || "New Field";
                    const newId = uniqueId(labelToId(finalLabel) || "new_field", fields.map(f => f.id));
                    const newField = {
                      id: newId,
                      label: finalLabel,
                      value_kind: "text" as const,
                      _isNew: true,
                      _clientId: generateId()
                    } as unknown as LandlordField;
                    setFields(prev => [...prev, newField]);
                    return newId;
                  }}
                />
              </div>
            )}

            {/* ── Test Tab ── */}
            {activeTab === "Test" && (
              <PropertyTestLab
                propertyId={id}
                title={title}
                description={description}
                fields={fields}
                questions={questions}
                variables={variables}
                aiInstructions={aiInstructions}
                testPersonas={testPersonas}
                onTestPersonasChange={setTestPersonas}
              />
            )}

            {/* ── Variables Tab ── */}
            {activeTab === "Variables" && (
              <div className="space-y-4">
                <div>
                  <h3 className="text-sm font-medium text-foreground/80">Template variables</h3>
                  <p className="text-xs text-foreground/60">
                    Define custom variables to insert into question text using{" "}
                    <code className="font-mono text-[11px]">{"{{key}}"}</code> syntax.
                  </p>
                </div>
                <VariablesSection
                  variables={variables}
                  onChange={handleVariablesChange}
                  onBeforeDelete={(index) => {
                    requestDeleteVariable(index);
                    return false;
                  }}
                />
              </div>
            )}

            {/* ── Rules Tab ── */}
            {activeTab === "Rules" && (
              <div className="space-y-6">
                <RulesSummary
                  questions={questions}
                  fields={fields}
                  variables={variables}
                />
              </div>
            )}

            {/* ── Links Tab ── */}
            {activeTab === "Links" && (
              <div className="space-y-5">
                <p className="text-sm text-foreground/60">
                  Shared with qualified applicants at the end of the screening.
                </p>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground/60">Video tour link</label>
                  <input type="url" placeholder="https://…" value={links.videoUrl} onChange={(e) => setLinks((prev) => ({ ...prev, videoUrl: e.target.value }))} className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 text-sm focus:border-teal-700/60 focus:bg-white focus:outline-none" />
                </div>
                <div className="space-y-1">
                  <label className="text-xs font-medium text-foreground/60">Booking link</label>
                  <input type="url" placeholder="https://…" value={links.bookingUrl} onChange={(e) => setLinks((prev) => ({ ...prev, bookingUrl: e.target.value }))} className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 text-sm focus:border-teal-700/60 focus:bg-white focus:outline-none" />
                </div>
              </div>
            )}

                        {/* ── AI Behavior Tab ── */}
            {activeTab === "AI Behavior" && (
              <div className="space-y-5">

                {/* Tone & Style */}
                <div className="space-y-4 rounded-lg border border-foreground/8 bg-[#f7f9f8] p-5">
                  <div>
                    <h3 className="text-sm font-medium text-foreground/80">Tone &amp; style</h3>
                    <p className="mt-0.5 text-[11px] text-foreground/55">How the AI should communicate throughout the screening.</p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground/60">Style instructions</label>
                    <textarea rows={3} value={aiInstructions.style} onChange={(e) => setAiInstructions((prev) => ({ ...prev, style: e.target.value }))} placeholder="e.g. Be concise and friendly. Use a professional tone. Avoid long paragraphs." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
                  </div>
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <label className="text-xs font-medium text-foreground/60">Example conversations</label>
                      <button type="button" onClick={() => setAiInstructions((prev) => ({ ...prev, examples: [...(prev.examples ?? []), { user: "", assistant: "" }] }))} className="text-xs text-teal-700 hover:underline">
                        + Add example
                      </button>
                    </div>
                    <p className="text-[11px] text-foreground/55">Show the AI how to respond in specific scenarios.</p>
                    {(aiInstructions.examples ?? []).length === 0 && (
                      <p className="text-sm text-foreground/40">No examples yet.</p>
                    )}
                    {(aiInstructions.examples ?? []).map((ex, i) => (
                      <div key={i} className="space-y-2 rounded-lg border border-foreground/8 bg-white p-3">
                        <div className="flex items-center justify-between">
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-foreground/40">Example {i + 1}</span>
                          <button type="button" onClick={() => setAiInstructions((prev) => ({ ...prev, examples: (prev.examples ?? []).filter((_, j) => j !== i) }))} className="text-xs text-foreground/50 hover:text-red-500">Remove</button>
                        </div>
                        <div>
                          <label className="mb-1 block text-xs text-foreground/60">Applicant says:</label>
                          <input type="text" value={ex.user} onChange={(e) => { const next = [...(aiInstructions.examples ?? [])]; next[i] = { ...next[i], user: e.target.value }; setAiInstructions((prev) => ({ ...prev, examples: next })); }} placeholder="e.g. Is the apartment pet-friendly?" className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-1.5 text-sm focus:border-teal-700/60 focus:outline-none" />
                        </div>
                        <div>
                          <label className="mb-1 block text-xs text-foreground/60">AI responds:</label>
                          <textarea rows={2} value={ex.assistant} onChange={(e) => { const next = [...(aiInstructions.examples ?? [])]; next[i] = { ...next[i], assistant: e.target.value }; setAiInstructions((prev) => ({ ...prev, examples: next })); }} placeholder="e.g. We do allow small pets with a $500 deposit. Do you have any pets?" className="w-full resize-none rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-1.5 text-sm focus:border-teal-700/60 focus:outline-none" />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Screening responses */}
                <div className="space-y-4 rounded-lg border border-foreground/8 bg-[#f7f9f8] p-5">
                  <div>
                    <h3 className="text-sm font-medium text-foreground/80">Screening responses</h3>
                    <p className="mt-0.5 text-[11px] text-foreground/55">How the AI handles applicants who fail a screening rule.</p>
                  </div>
                  <div className="space-y-1">
                    <label className="text-xs font-medium text-foreground/60">Rejection</label>
                    <p className="text-[11px] text-foreground/55">When the applicant's answer fails a screening rule.</p>
                    <textarea rows={2} value={aiInstructions.rejectionPrompt} onChange={(e) => setAiInstructions((prev) => ({ ...prev, rejectionPrompt: e.target.value }))} placeholder="e.g. Let the applicant know they don't meet the requirement, state the reason, and close the conversation." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
                  </div>
                </div>

                {/* Conversation */}
                <div className="space-y-4 rounded-lg border border-foreground/8 bg-[#f7f9f8] p-5">
                  <h3 className="text-sm font-medium text-foreground/80">Conversation</h3>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground/60">Off-topic limit</label>
                      <p className="text-[11px] text-foreground/55">Consecutive off-topic messages before auto-rejection. 0 = unlimited.</p>
                      <input type="number" min={0} value={aiInstructions.offTopicLimit ?? 3} onChange={(e) => setAiInstructions((prev) => ({ ...prev, offTopicLimit: Math.max(0, parseInt(e.target.value) || 0) }))} className="w-24 rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm focus:border-teal-700/60 focus:outline-none" />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground/60">Post-qualified follow-ups</label>
                      <p className="text-[11px] text-foreground/55">Messages allowed after qualification. 0 = close immediately.</p>
                      <input type="number" min={0} value={aiInstructions.qualifiedFollowUps ?? 3} onChange={(e) => setAiInstructions((prev) => ({ ...prev, qualifiedFollowUps: Math.max(0, parseInt(e.target.value) || 0) }))} className="w-24 rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm focus:border-teal-700/60 focus:outline-none" />
                    </div>
                  </div>

                </div>

                {/* Opening greeting — collapsible, rarely changed */}
                <details className="rounded-lg border border-foreground/8 bg-[#f7f9f8]">
                  <summary className="flex cursor-pointer select-none items-center justify-between px-5 py-4">
                    <span className="text-sm font-medium text-foreground/80">Opening greeting</span>
                    <span className="text-[11px] text-foreground/40">optional</span>
                  </summary>
                  <div className="space-y-3 border-t border-foreground/6 px-5 pb-5 pt-4">
                    <p className="text-[11px] text-foreground/55">Custom instructions for how the AI opens the conversation. Leave blank to use the default.</p>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground/60">When the applicant&apos;s name is known</label>
                      <p className="text-[11px] text-foreground/55">The URL will contain <code className="font-mono text-[10px]">?name=…</code>. Use <code className="font-mono text-[10px]">{"{name}"}</code> to include it.</p>
                      <textarea rows={2} value={aiInstructions.greetingWithName} onChange={(e) => setAiInstructions((prev) => ({ ...prev, greetingWithName: e.target.value }))} placeholder="e.g. Greet {name} warmly by name, briefly introduce yourself, and ask about their move-in date." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
                    </div>
                    <div className="space-y-1">
                      <label className="text-xs font-medium text-foreground/60">When the applicant&apos;s name is unknown</label>
                      <textarea rows={2} value={aiInstructions.greetingWithoutName} onChange={(e) => setAiInstructions((prev) => ({ ...prev, greetingWithoutName: e.target.value }))} placeholder="e.g. Very briefly introduce yourself and ask for the applicant's name first." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
                    </div>
                  </div>
                </details>

              </div>
            )}

            {/* ── Debug Tab ── */}
            {activeTab === "Debug" && (
              <AgentDebugPanel trace={debugTrace} />
            )}

          </div>
        </section>

        <PropertyAgentChat
          propertyId={id}
          property={{ title, description, fields, questions, variables, links, aiInstructions, agentMemory }}
          open={chatOpen}
          onOpenChange={setChatOpen}
          pendingProposal={pendingProposal}
          onPendingProposalChange={(p) => {
            setPendingProposal(p);
            setProposalModalOpen(!!p);
          }}
          onReviewProposal={() => setProposalModalOpen(true)}
          onDebugTrace={setDebugTrace}
          onMemoryChange={setAgentMemory}
          onAiInstructionsChange={setAiInstructions}
        />

        <RuleProposalModal
          open={proposalModalOpen && !!pendingProposal}
          proposal={pendingProposal}
          existingQuestions={questions}
          existingFields={fields}
          existingVariables={variables}
          onConfirm={() => {
            if (pendingProposal) applyProposal(pendingProposal);
            setPendingProposal(null);
            setProposalModalOpen(false);
          }}
          onCancel={() => {
            setPendingProposal(null);
            setProposalModalOpen(false);
          }}
          onDismiss={() => {
            // ESC just hides the panel; the draft stays and the chat banner
            // brings it back. Only the explicit Cancel button discards it.
            setProposalModalOpen(false);
          }}
          onEditWithAI={() => {
            // Keep the proposal pending (the chat sends it back as context) and
            // hand the user to the chat to refine it.
            setProposalModalOpen(false);
            setChatOpen(true);
          }}
        />

      </div>

      <DeleteFieldDialog
        open={fieldDeleteIndex !== null}
        field={fieldDeleteIndex !== null ? (fields[fieldDeleteIndex] ?? null) : null}
        referencedQuestions={
          fieldDeleteIndex !== null
            ? questions.filter((q) => q.fieldIds.includes(fields[fieldDeleteIndex]?.id ?? ""))
            : []
        }
        variables={variables}
        onConfirm={() => confirmDeleteField()}
        onCancel={() => setFieldDeleteIndex(null)}
      />

      <DeleteVariableDialog
        open={varDeleteIndex !== null}
        variable={varDeleteIndex !== null ? (variables[varDeleteIndex] ?? null) : null}
        referencedQuestions={
          varDeleteIndex !== null
            ? getQuestionsWithVarInText(`{{${variables[varDeleteIndex]?.id ?? ""}}}`)
            : []
        }
        conditionReferencedQuestions={
          varDeleteIndex !== null
            ? getQuestionsWithVarInCondition(`{{${variables[varDeleteIndex]?.id ?? ""}}}`)
            : []
        }
        variables={variables}
        fields={fields}
        onConfirm={() => confirmDeleteVariable()}
        onCancel={() => setVarDeleteIndex(null)}
      />
      {renameModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-sm rounded-xl border border-black/8 bg-white p-0 shadow-xl">
            <form onSubmit={handleRenameSubmit} className="p-6">
              <h3 className="text-sm font-semibold text-[#1a2e2a]">Rename Property</h3>
              <p className="mt-2 text-sm text-[#1a2e2a]/60">
                Enter a new internal name for this property. Your active share link will remain unchanged.
              </p>
              <div className="mt-4">
                <input
                  type="text"
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  placeholder="e.g. 123 Main St"
                  autoFocus
                  disabled={renamePending}
                  className="w-full rounded-lg border border-black/10 px-3 py-2 text-sm focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20 disabled:opacity-60"
                />
              </div>
              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRenameModalOpen(false)}
                  disabled={renamePending}
                  className="rounded-lg border border-black/10 px-4 py-2 text-sm text-[#1a2e2a]/60 transition-colors hover:bg-[#f7f9f8] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={renamePending || !renameValue.trim() || renameValue.trim() === title}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {renamePending ? "Saving..." : "Save"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editSlugModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <dialog
            ref={editSlugDialogRef}
            className="w-full max-w-sm rounded-xl border border-black/8 bg-white p-0 shadow-xl"
            onClose={() => setEditSlugModalOpen(false)}
          >
            <form onSubmit={handleEditSlugSubmit} className="p-6">
              <h3 className="text-sm font-semibold text-[#1a2e2a]">Edit Share Link</h3>
              <p className="mt-2 text-sm text-[#1a2e2a]/60">
                Customize the URL applicants use to access the screening chat.
              </p>
              <div className="mt-4 flex items-center gap-2 rounded-lg border border-black/10 px-3 focus-within:border-teal-700/40 focus-within:ring-2 focus-within:ring-teal-700/20 bg-white">
                <span className="text-sm text-foreground/40 shrink-0">smart-tenant-chat.online/chat/</span>
                <input
                  type="text"
                  value={editSlugValue}
                  onChange={(e) => setEditSlugValue(e.target.value.toLowerCase().replace(/[^a-z0-9-]+/g, ""))}
                  placeholder="property-slug"
                  autoFocus
                  disabled={editSlugPending}
                  className="w-full py-2 text-sm focus:outline-none disabled:opacity-60 bg-transparent"
                />
              </div>
              <div className="mt-6 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditSlugModalOpen(false)}
                  disabled={editSlugPending}
                  className="rounded-lg border border-black/10 px-4 py-2 text-sm text-[#1a2e2a]/60 transition-colors hover:bg-[#f7f9f8] disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={editSlugPending || !editSlugValue.trim() || editSlugValue.trim() === slug}
                  className="rounded-lg bg-teal-700 px-4 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  {editSlugPending ? "Saving..." : "Save"}
                </button>
              </div>
            </form>
          </dialog>
        </div>
      )}

      {/* Share Link Modal */}
      <ShareLinkModal 
        open={shareModalOpen} 
        slug={slug} 
        onClose={() => setShareModalOpen(false)} 
      />
    </>
  );
}
