"use client";

import { useEffect, useState } from "react";
import { PropertySettingsPanel, settingsTabs, type SettingsTab } from "@/app/components/PropertySettingsPanel";
import FlowEditor from "@/app/components/FlowEditor";
import { RuleProposalModal, type Proposal } from "@/app/components/RuleProposalModal";
import { applyProposalToProperty } from "@/lib/apply-proposal";
import type { EvaluationResult } from "@/lib/testing/evaluator";
import type { Interview, QuestionScenario } from "@/lib/testing/question-scenarios";
import type { GeneratePropertyResult } from "@/app/api/generate-property/route";
import { ANTHROPIC_PRICING, computeAnthropicCost, type ModelUsage } from "@/lib/pricing";

type Review = { proposal?: Proposal; after?: Interview; grade?: EvaluationResult; spend?: ModelUsage[] };
const button = "rounded-lg border border-teal-700 px-4 py-2 text-sm font-medium text-teal-800 hover:bg-teal-50 disabled:opacity-50";
const primary = "rounded-lg bg-teal-800 px-4 py-2 text-sm font-medium text-white hover:bg-teal-900 disabled:opacity-50";

async function post<T>(url: string, payload: unknown): Promise<T> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  if (response.redirected || response.status === 401) throw new Error("Sign in to run generation or the AI judge.");
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed. Try again.");
  return data;
}

export function EvaluationWorkbench({ scenarios, instructions }: { scenarios: QuestionScenario[]; instructions: string }) {
  const [id, setId] = useState(scenarios[0].id);
  const [busy, setBusy] = useState(false);
  const scenario = scenarios.find(item => item.id === id)!;
  return <main className="w-full px-4 py-8 sm:px-6 xl:px-8">
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div><h1 className="text-3xl font-semibold tracking-tight">Question generation evaluator</h1>
        <p className="mt-2 text-sm text-gray-600">Inspect the starting interview, run a prompt, then review and accept its proposal.</p></div>
      <label className="grid gap-1 text-sm font-medium">Scenario
        <select className="max-w-full rounded-lg border border-gray-300 bg-white p-2" value={id} disabled={busy} onChange={e => setId(e.target.value)}>
          {scenarios.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select></label>
    </header>
    <ScenarioRun key={id} scenario={scenario} setBusy={setBusy} />
    <details className="mt-6 rounded-lg border border-gray-200 p-4"><summary className="cursor-pointer text-sm font-medium">Judge instructions</summary>
      <pre className="mt-3 whitespace-pre-wrap text-xs leading-relaxed">{instructions}</pre></details>
  </main>;
}

function ScenarioRun({ scenario, setBusy }: { scenario: QuestionScenario; setBusy: (value: boolean) => void }) {
  const [stepIndex, setStep] = useState(0);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [tab, setTab] = useState<"Questions" | "Cost" | SettingsTab>("Questions");
  const [view, setView] = useState<"before" | "after">("before");
  const [task, setTask] = useState("");
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const storageKey = "question-eval-v3:" + scenario.id;
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(storageKey) || "null");
      if (Array.isArray(saved?.reviews) && scenario.steps[saved.stepIndex]) {
        setReviews(saved.reviews); setStep(saved.stepIndex);
        setView(saved.reviews[saved.stepIndex]?.after ? "after" : "before");
      }
    } catch { /* A run can still proceed with storage disabled. */ }
    setReady(true);
  }, [storageKey, scenario]);
  useEffect(() => {
    if (ready) {
      try { sessionStorage.setItem(storageKey, JSON.stringify({ reviews, stepIndex })); } catch { /* In-memory run. */ }
    }
  }, [ready, storageKey, reviews, stepIndex]);

  const step = scenario.steps[stepIndex];
  const review = reviews[stepIndex] ?? {};
  const before = reviews[stepIndex - 1]?.after ?? scenario.initial;
  const snapshot = view === "after" && review.after ? review.after : before;
  function update(patch: Partial<Review>) {
    setReviews(old => {
      const next = [...old]; next[stepIndex] = { ...next[stepIndex], ...patch }; return next;
    });
  }
  function navigate(index: number) {
    setStep(index); setView(reviews[index]?.after ? "after" : "before"); setError("");
  }
  async function run(action: "generate" | "grade") {
    setError(""); setTask(action); setBusy(true);
    try {
      if (action === "generate") {
        const result = await post<GeneratePropertyResult & { usage?: ModelUsage[] }>("/api/generate-property", {
          description: step.prompt, existingFields: before.fields, existingQuestions: before.questions,
          variables: before.variables, links: before.links, aiInstructions: before.aiInstructions,
        });
        const { questions, usage = [], ...rest } = result;
        update({ proposal: { ...rest, proposedQuestions: questions }, spend: [...(review.spend ?? []), ...usage] });
      } else {
        const grade = await post<EvaluationResult>("/api/testing/grade-question", {
          scenario: scenario.id, step: stepIndex, before, after: review.after, proposal: review.proposal,
        });
        update({ grade, spend: [...(review.spend ?? []), ...(grade.usage ? [grade.usage] : [])] });
      }
    } catch (err) { setError(err instanceof Error ? err.message : "Request failed."); }
    finally { setTask(""); setBusy(false); }
  }
  return <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] xl:grid-cols-[minmax(0,1fr)_22rem]">
    <section className="min-w-0">
      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold">Question flow</h2>
        <div className="flex gap-1" aria-label="Interview snapshot">
          {(["before", "after"] as const).map(v => <button key={v} aria-pressed={view === v} className={view === v ? primary : button}
            disabled={v === "after" && !review.after} onClick={() => setView(v)}>{v === "before" ? "Before" : "After"}</button>)}
        </div>
      </div>
      <div className="overflow-hidden rounded-xl border border-black/10 bg-white">
        <nav aria-label="Interview sections" className="flex flex-wrap border-b border-black/10 px-3">
          {(["Questions", ...settingsTabs, "Cost"] as const).map(item =>
            <button type="button" key={item} aria-pressed={tab === item} onClick={() => setTab(item)}
              className={`border-b-2 px-3 py-3 text-sm font-medium ${tab === item ? "border-teal-700 text-teal-700" : "border-transparent text-foreground/60 hover:text-foreground"}`}>
              {item}
            </button>)}
        </nav>
        <div className="overflow-auto p-4 sm:p-6 lg:h-[clamp(28rem,70dvh,64rem)] lg:[scrollbar-gutter:stable]" key={scenario.id + stepIndex + view}>
          {tab === "Cost" ? <CostTable reviews={reviews} /> : tab === "Questions" ? <FlowEditor readOnly fields={snapshot.fields} questions={snapshot.questions}
            customVariables={snapshot.variables} aiInstructions={snapshot.aiInstructions} /> :
            <PropertySettingsPanel tab={tab} {...snapshot} />}
        </div>
      </div>
    </section>
    <aside className="space-y-5 rounded-xl border border-gray-200 bg-white p-5">
      <div><p className="text-sm font-medium text-teal-800">Prompt {stepIndex + 1} of {scenario.steps.length}</p>
        <h2 className="mt-2 text-lg font-semibold">{step.prompt}</h2></div>
      <section><h3 className="mb-2 font-semibold">Assessment criteria</h3>
        <ul className="list-disc space-y-2 pl-5 text-sm leading-relaxed">
          {step.requirements.map(criterion => <li key={criterion}>{criterion}</li>)}
        </ul>
      </section>

      <div className="flex flex-wrap gap-2">
        {!review.after && <button className={primary} disabled={!ready || !!task || !!review.proposal} onClick={() => run("generate")}>{task === "generate" ? "Generating…" : "Run prompt"}</button>}
        {review.after && <button className={button} disabled={!!task} onClick={() => run("grade")}>{task === "grade" ? "Grading…" : "Run AI judge"}</button>}
        {stepIndex > 0 && <button className={button} disabled={!!task} onClick={() => navigate(stepIndex - 1)}>Previous prompt</button>}
        {review.after && stepIndex + 1 < scenario.steps.length && <button className={primary} disabled={!!task} onClick={() => navigate(stepIndex + 1)}>Next prompt</button>}
      </div>
      {error && <p role="alert" className="text-sm text-red-700">{error} {error.startsWith("Sign in") && <a className="underline" href="/login?next=/question-evaluator">Sign in</a>}</p>}
      {review.grade && <section aria-live="polite" className="space-y-2 border-t pt-4 text-sm">
        <h3 className="font-semibold">AI assessment · {review.grade.pass ? "Pass" : "Fail"} · {review.grade.score}/100</h3>
        <p>{review.grade.summary}</p>
        {[...review.grade.failedRequirements.map(r => "Fail: " + r), ...review.grade.passedRequirements.map(r => "Pass: " + r)].map((r,i) => <p key={i}>{r}</p>)}
      </section>}
      {reviews.some(r => r?.proposal) && <button className="text-sm text-teal-800 underline" disabled={!!task} onClick={() => {
        setReviews([]); setStep(0); setView("before"); setError("");
      }}>Restart scenario</button>}
    </aside>
    <RuleProposalModal open={!!review.proposal && !review.after} proposal={review.proposal ?? null}
      existingFields={before.fields} existingQuestions={before.questions} existingVariables={before.variables}
      onConfirm={() => { if (review.proposal) { update({ after: applyProposalToProperty(before, review.proposal) }); setView("after"); } }} />
  </div>;
}

const usd = (n: number) => "$" + n.toFixed(4);

/** Estimated spend for this scenario run, from the usage each API call reported. */
function CostTable({ reviews }: { reviews: Review[] }) {
  const byModel = new Map<string, { calls: number; input: number; cacheWrite: number; cacheRead: number; output: number; cost: number }>();
  for (const call of reviews.flatMap(r => r?.spend ?? [])) {
    const row = byModel.get(call.model) ?? { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, cost: 0 };
    row.calls++; row.input += call.input_tokens ?? 0; row.cacheWrite += call.cache_creation_input_tokens ?? 0;
    row.cacheRead += call.cache_read_input_tokens ?? 0; row.output += call.output_tokens ?? 0;
    row.cost += computeAnthropicCost(call.model, call);
    byModel.set(call.model, row);
  }
  const perPrompt = reviews.map(r => (r?.spend ?? []).reduce((sum, c) => sum + computeAnthropicCost(c.model, c), 0));
  const total = perPrompt.reduce((a, b) => a + b, 0);
  if (!byModel.size) return <p className="text-sm text-gray-600">No API calls yet. Run a prompt or the AI judge to see estimated cost.</p>;
  return <div className="space-y-6 text-sm">
    <p className="text-2xl font-semibold">{usd(total)} <span className="text-sm font-normal text-gray-600">estimated for this scenario run</span></p>
    <div className="overflow-x-auto"><table className="w-full text-left tabular-nums">
      <thead className="border-b text-gray-600"><tr>{["Model", "Calls", "Input", "Cache write", "Cache read", "Output", "Cost"].map(h => <th key={h} className="py-2 pr-4 font-medium">{h}</th>)}</tr></thead>
      <tbody>{[...byModel].map(([model, r]) => <tr key={model} className="border-b border-gray-100">
        <td className="py-2 pr-4 font-mono text-xs">{model}</td><td className="pr-4">{r.calls}</td>
        <td className="pr-4">{r.input.toLocaleString()}</td><td className="pr-4">{r.cacheWrite.toLocaleString()}</td>
        <td className="pr-4">{r.cacheRead.toLocaleString()}</td><td className="pr-4">{r.output.toLocaleString()}</td>
        <td className="pr-4">{model in ANTHROPIC_PRICING ? usd(r.cost) : "no price set"}</td></tr>)}</tbody>
    </table></div>
    <div><h3 className="mb-2 font-semibold">By prompt</h3>
      <ul className="space-y-1">{perPrompt.map((cost, i) => cost > 0 && <li key={i}>Prompt {i + 1}: {usd(cost)}</li>)}</ul></div>
    <p className="text-xs text-gray-500">List prices from lib/pricing.ts. Includes repair retries and acceptance-check calls; excludes calls that failed.</p>
  </div>;
}
