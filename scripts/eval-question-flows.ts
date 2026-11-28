/**
 * Question-flow evaluation: runs every scenario in lib/testing/question-scenarios.ts
 * through the real generation code (generatePropertyProposal), accepts each
 * proposal like the evaluator page does, and captures it for review. Costs real API money.
 *
 *   npx tsx --env-file=.env.local scripts/eval-question-flows.ts [--model haiku|sonnet|opus] [--effort low|medium|high]
 *     [--runs N] [--scenarios id,id] [--budget USD] [--out file.json] [--judge] [--scenario-file f.json]
 *
 * Without --model/--effort it runs the production GENERATION_MODEL/GENERATION_EFFORT.
 * Overrides rewrite only the generation request in flight (fetch interception),
 * so production code keeps one source of truth for the model. --judge also runs
 * the LLM judge (MODEL) on every step.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { generatePropertyProposal } from "../app/api/generate-property/route";
import { applyProposalToProperty, resultToProposalInput } from "../lib/apply-proposal";
import { GENERATION_EFFORT, GENERATION_MODEL, HAIKU_MODEL, MODEL, SONNET_MODEL } from "../lib/anthropic";
import { computeAnthropicCost, type ModelUsage } from "../lib/pricing";
import { questionScenarios, type Interview } from "../lib/testing/question-scenarios";
import { evaluateOutput } from "../lib/testing/evaluator";

const key = process.env.CLAUDE_API_KEY;
if (!key) { console.error("CLAUDE_API_KEY not set"); process.exit(1); }

const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const aliases: Record<string, string> = { haiku: HAIKU_MODEL, sonnet: SONNET_MODEL, opus: MODEL };
const model = aliases[arg("model") ?? ""] ?? arg("model") ?? GENERATION_MODEL;
const effort = arg("effort") ?? GENERATION_EFFORT;
const runs = Number(arg("runs") ?? 1);
const budget = Number(arg("budget") ?? 1);
const only = arg("scenarios")?.split(",");
const judge = argv.includes("--judge");

let spent = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (spent > budget) throw new Error(`budget $${budget} exceeded`);
  if (String(url).includes("api.anthropic.com") && typeof init?.body === "string") {
    const body = JSON.parse(init.body);
    if (body.model === GENERATION_MODEL && body.output_config?.effort === GENERATION_EFFORT) {
      body.model = model;
      body.output_config = { effort };
      const headers = { ...(init.headers as Record<string, string>) };
      if (model === HAIKU_MODEL) { delete body.fallbacks; delete headers["anthropic-beta"]; }
      init = { ...init, headers, body: JSON.stringify(body) };
    }
  }
  return realFetch(url, init);
};

type StepResult = {
  run: number; scenarioName: string; prompt: string; requirements: string[];
  before: Interview; proposal?: Awaited<ReturnType<typeof generatePropertyProposal>>;
  scenario: string; step: number; error?: string; seconds: number; usd: number; judge?: { pass: boolean; score: number; failed: string[] }; after: Interview };

async function runScenario(scenario: (typeof questionScenarios)[number], run: number): Promise<StepResult[]> {
  const results: StepResult[] = [];
  let state: Interview = scenario.initial;
  for (const [i, step] of scenario.steps.entries()) {
    const usage: ModelUsage[] = [];
    const started = Date.now();
    const before = state;
    let error: string | undefined;
    let proposal: StepResult["proposal"];
    try {
      proposal = await generatePropertyProposal(key!, {
        description: step.prompt, existingFields: before.fields, existingQuestions: before.questions,
        variables: before.variables, links: before.links, aiInstructions: before.aiInstructions,
        onUsage: (u, m) => usage.push({ model: m === GENERATION_MODEL ? model : m, ...u }),
      });
      state = applyProposalToProperty(before, resultToProposalInput(proposal));
    } catch (err) {
      error = err instanceof Error ? err.message.slice(0, 300) : String(err);
    }
    const seconds = (Date.now() - started) / 1000;
    let judged: StepResult["judge"];
    if (judge && !error) {
      const g = await evaluateOutput(key!, {
        id: scenario.id, name: scenario.name, prompt: step.prompt, requirements: step.requirements,
        description: "Evaluate the accepted edit using the complete before and after interviews and the proposed changes.",
        existingQuestions: before.questions, existingFields: before.fields,
      }, { ...proposal, before, after: state } as Parameters<typeof evaluateOutput>[2]);
      if (g.usage) usage.push(g.usage);
      judged = { pass: g.pass, score: g.score, failed: g.failedRequirements };
    }
    const usd = usage.reduce((s, u) => s + computeAnthropicCost(u.model, u), 0);
    spent += usd;
    results.push({ run, scenarioName: scenario.name, prompt: step.prompt, requirements: step.requirements,
      before, proposal, scenario: scenario.id, step: i, error, seconds, usd, judge: judged, after: state });
    console.log(`${error ? "generation error" : "captured"} ${scenario.id}#${i + 1} ${seconds.toFixed(0)}s $${usd.toFixed(4)}${judged ? ` judge=${judged.pass ? "pass" : "fail"}(${judged.score})` : ""}`);
  }
  return results;
}

async function main() {
  console.log(`model=${model} effort=${effort} runs=${runs} budget=$${budget}`);
  // --scenario-file: JSON [{id,name,steps:[{prompt,requirements}]}], run against the standard initial interview
  const file = arg("scenario-file");
  const pool = file ? JSON.parse(readFileSync(file, "utf8")).map((s: object) => ({ ...questionScenarios[0], ...s, initial: questionScenarios[0].initial })) as typeof questionScenarios : questionScenarios;
  const scenarios = pool.filter((s) => !only || only.includes(s.id));
  const all: StepResult[][] = [];
  for (let r = 0; r < runs; r++) {
    console.log(`--- run ${r + 1}/${runs}`);
    all.push((await Promise.all(scenarios.map(scenario => runScenario(scenario, r + 1)))).flat());
  }
  const steps = all.flat();
  const errors = steps.filter(s => s.error).length;
  const seconds = steps.map((s) => s.seconds).sort((a, b) => a - b);
  console.log(`\n${model} @ ${effort}: ${steps.length - errors} proposals captured, ${errors} generation errors, ` +
    `$${spent.toFixed(3)} total, $${(spent / steps.length).toFixed(4)}/step, ` +
    `median ${seconds[Math.floor(seconds.length / 2)].toFixed(0)}s, max ${seconds.at(-1)!.toFixed(0)}s`);
  const out = arg("out");
  if (out) writeFileSync(out, JSON.stringify({ model, effort, runs, judgeEnabled: judge, spent, steps }, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
