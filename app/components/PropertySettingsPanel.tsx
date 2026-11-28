"use client";

import type { ComponentProps, Dispatch, SetStateAction } from "react";
import type { PropertyLinks, PropertyVariable, AiInstructions } from "@/lib/property";
import type { LandlordField } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import RulesSummary from "@/app/components/RulesSummary";
import LandlordFieldsSection from "@/app/components/LandlordFieldsSection";
import VariablesSection from "@/app/components/VariablesSection";

export const settingsTabs = ["Fields", "Variables", "Rules", "Links", "AI Behavior"] as const;
export type SettingsTab = typeof settingsTabs[number];

type Props = {
  tab: SettingsTab;
  fields: LandlordField[];
  questions: Question[];
  variables: PropertyVariable[];
  links: PropertyLinks;
  aiInstructions: AiInstructions;
  edits?: {
    fields: Pick<ComponentProps<typeof LandlordFieldsSection>, "onChange" | "onBeforeDelete">;
    variables: Pick<ComponentProps<typeof VariablesSection>, "onChange" | "onBeforeDelete">;
    setLinks: Dispatch<SetStateAction<PropertyLinks>>;
    setAiInstructions: Dispatch<SetStateAction<AiInstructions>>;
  };
};

export function PropertySettingsPanel({ tab, fields, questions, variables, links, aiInstructions, edits }: Props) {
  return (
    <fieldset disabled={!edits} className="min-w-0 disabled:[&_button]:hidden">
      {tab === "Fields" && (
        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-medium text-foreground/80">Data schema</h3>
            <p className="text-xs text-foreground/60">
              Define fields to store applicant answers (used by questions and reject branches).
            </p>
          </div>

          <LandlordFieldsSection fields={fields} onChange={edits?.fields.onChange ?? (() => {})} onBeforeDelete={edits?.fields.onBeforeDelete} />
        </div>
      )}
      {tab === "Variables" && (
        <div className="space-y-4">
          <div>
            <h3 className="text-sm font-medium text-foreground/80">Template variables</h3>
            <p className="text-xs text-foreground/60">
              Define values to reuse in question text and rules. Type{" "}
              <code className="font-mono text-[11px]">{"{"}</code> in any text box to insert one.
            </p>
          </div>
          <VariablesSection variables={variables} onChange={edits?.variables.onChange ?? (() => {})} onBeforeDelete={edits?.variables.onBeforeDelete} />
        </div>
      )}
      {tab === "Rules" && (
        <div className="space-y-6">
          <RulesSummary
            questions={questions}
            fields={fields}
            variables={variables}
          />
        </div>
      )}
      {tab === "Links" && (
        <div className="space-y-5">
          <p className="text-sm text-foreground/60">
            Shared with qualified applicants at the end of the screening.
          </p>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground/60">Video tour link</label>
            <input type="url" placeholder="https://…" value={links.videoUrl} onChange={(e) => edits?.setLinks((prev) => ({ ...prev, videoUrl: e.target.value }))} className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 text-sm focus:border-teal-700/60 focus:bg-white focus:outline-none" />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground/60">Booking link</label>
            <input type="url" placeholder="https://…" value={links.bookingUrl} onChange={(e) => edits?.setLinks((prev) => ({ ...prev, bookingUrl: e.target.value }))} className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-2 text-sm focus:border-teal-700/60 focus:bg-white focus:outline-none" />
          </div>
        </div>
      )}
      {tab === "AI Behavior" && (
        <div className="space-y-5">

          {/* Tone & Style */}
          <div className="space-y-4 rounded-lg border border-foreground/8 bg-[#f7f9f8] p-5">
            <div>
              <h3 className="text-sm font-medium text-foreground/80">Tone &amp; style</h3>
              <p className="mt-0.5 text-[11px] text-foreground/55">How the AI should communicate throughout the screening.</p>
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground/60">Style instructions</label>
              <textarea rows={3} value={aiInstructions.style} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, style: e.target.value }))} placeholder="e.g. Be concise and friendly. Use a professional tone. Avoid long paragraphs." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-foreground/60">Example conversations</label>
                <button type="button" onClick={() => edits?.setAiInstructions((prev) => ({ ...prev, examples: [...(prev.examples ?? []), { user: "", assistant: "" }] }))} className="text-xs text-teal-700 hover:underline">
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
                    <button type="button" onClick={() => edits?.setAiInstructions((prev) => ({ ...prev, examples: (prev.examples ?? []).filter((_, j) => j !== i) }))} className="text-xs text-foreground/50 hover:text-red-500">Remove</button>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-foreground/60">Applicant says:</label>
                    <input type="text" value={ex.user} onChange={(e) => { const next = [...(aiInstructions.examples ?? [])]; next[i] = { ...next[i], user: e.target.value }; edits?.setAiInstructions((prev) => ({ ...prev, examples: next })); }} placeholder="e.g. Is the apartment pet-friendly?" className="w-full rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-1.5 text-sm focus:border-teal-700/60 focus:outline-none" />
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-foreground/60">AI responds:</label>
                    <textarea rows={2} value={ex.assistant} onChange={(e) => { const next = [...(aiInstructions.examples ?? [])]; next[i] = { ...next[i], assistant: e.target.value }; edits?.setAiInstructions((prev) => ({ ...prev, examples: next })); }} placeholder="e.g. We do allow small pets with a $500 deposit. Do you have any pets?" className="w-full resize-none rounded-lg border border-foreground/10 bg-[#f7f9f8] px-3 py-1.5 text-sm focus:border-teal-700/60 focus:outline-none" />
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
              <textarea rows={2} value={aiInstructions.rejectionPrompt} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, rejectionPrompt: e.target.value }))} placeholder="e.g. Let the applicant know they don't meet the requirement, state the reason, and close the conversation." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
            </div>
          </div>

          {/* Conversation */}
          <div className="space-y-4 rounded-lg border border-foreground/8 bg-[#f7f9f8] p-5">
            <h3 className="text-sm font-medium text-foreground/80">Conversation</h3>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground/60">Off-topic limit</label>
                <p className="text-[11px] text-foreground/55">Consecutive off-topic messages before auto-rejection. 0 = unlimited.</p>
                <input type="number" min={0} value={aiInstructions.offTopicLimit ?? 3} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, offTopicLimit: Math.max(0, parseInt(e.target.value) || 0) }))} className="w-24 rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm focus:border-teal-700/60 focus:outline-none" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground/60">Post-qualified follow-ups</label>
                <p className="text-[11px] text-foreground/55">Messages allowed after qualification. 0 = close immediately.</p>
                <input type="number" min={0} value={aiInstructions.qualifiedFollowUps ?? 3} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, qualifiedFollowUps: Math.max(0, parseInt(e.target.value) || 0) }))} className="w-24 rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm focus:border-teal-700/60 focus:outline-none" />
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
                <textarea rows={2} value={aiInstructions.greetingWithName} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, greetingWithName: e.target.value }))} placeholder="e.g. Greet {name} warmly by name, briefly introduce yourself, and ask about their move-in date." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-medium text-foreground/60">When the applicant&apos;s name is unknown</label>
                <textarea rows={2} value={aiInstructions.greetingWithoutName} onChange={(e) => edits?.setAiInstructions((prev) => ({ ...prev, greetingWithoutName: e.target.value }))} placeholder="e.g. Very briefly introduce yourself and ask for the applicant's name first." className="w-full resize-none rounded-lg border border-foreground/10 bg-white px-3 py-2 text-sm text-foreground placeholder:text-foreground/40 focus:border-teal-700/60 focus:outline-none" />
              </div>
            </div>
          </details>

        </div>
      )}
    </fieldset>
  );
}
