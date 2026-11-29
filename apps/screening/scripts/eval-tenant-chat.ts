/**
 * Tenant chat scenarios: plays every scenario in lib/testing/chat-scenarios.ts
 * (ambiguous, unclear and incomplete applicant replies) through the real chat
 * logic and prints each transcript beside its expected behavior for review.
 * No automatic pass/fail: a person (or Claude, while coding) judges the output.
 * Same scenarios as /chat-evaluator. Costs real API money.
 *
 *   npx tsx --env-file=.env.local scripts/eval-tenant-chat.ts [--respond haiku|sonnet|opus] [--respond-effort low|medium|high]
 *     [--extract-effort low|medium|high] [--runs N] [--cases id,id] [--budget USD] [--out file.json]
 *
 * Overrides rewrite the respond / extract requests in flight, so production code
 * keeps one source of truth (TENANT_CHAT_MODEL, HAIKU_MODEL).
 */
import { writeFileSync } from "node:fs";
import { runChatScenario } from "../app/api/testing/run-chat/route";
import { HAIKU_MODEL, OPUS_MODEL, SONNET_MODEL } from "../lib/anthropic";
import { computeAnthropicCost } from "../lib/pricing";
import { chatScenarios } from "../lib/testing/chat-scenarios";

const key = process.env.CLAUDE_API_KEY;
if (!key) { console.error("CLAUDE_API_KEY not set"); process.exit(1); }
const argv = process.argv.slice(2);
const arg = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const aliases: Record<string, string> = { haiku: HAIKU_MODEL, sonnet: SONNET_MODEL, opus: OPUS_MODEL };
const respondModel = aliases[arg("respond") ?? ""];
const respondEffort = arg("respond-effort");
const extractEffort = arg("extract-effort");
const runs = Number(arg("runs") ?? 1);
const budget = Number(arg("budget") ?? 1);
const only = arg("cases")?.split(",");

let spent = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (spent > budget) throw new Error(`budget $${budget} exceeded`);
  if (!String(url).includes("api.anthropic.com") || typeof init?.body !== "string") return realFetch(url, init);
  const body = JSON.parse(init.body);
  const tool = body.tools?.[0]?.name;
  const headers = { ...(init.headers as Record<string, string>) };
  if (tool === "screen_response" && (respondModel || respondEffort)) {
    if (respondModel) body.model = respondModel;
    if (respondEffort) body.output_config = { effort: respondEffort };
    if (body.model === HAIKU_MODEL) { delete body.fallbacks; delete headers["anthropic-beta"]; }
  }
  if (tool === "extract_fields" && extractEffort) body.output_config = { effort: extractEffort };
  const res = await realFetch(url, { ...init, headers, body: JSON.stringify(body) });
  const data = await res.clone().json().catch(() => null);
  if (data?.usage) spent += computeAnthropicCost(body.model, data.usage);
  return res;
};

async function main() {
  console.log(`respond=${respondModel ?? "TENANT_CHAT_MODEL"}${respondEffort ? `@${respondEffort}` : ""} extract-effort=${extractEffort ?? "default"} runs=${runs}`);
  const selected = chatScenarios.filter((s) => !only || only.includes(s.id));
  const out = [];
  for (let r = 0; r < runs; r++) {
    const results = await Promise.all(selected.map(async (s) => {
      const start = Date.now();
      const seconds = () => (Date.now() - start) / 1000;
      try { const run = await runChatScenario(key!, s); return { s, run, error: "", seconds: seconds() }; }
      catch (err) { return { s, run: null, error: (err as Error).message, seconds: seconds() }; }
    }));
    // Each turn (greeting included) is one round trip; extraction + reply for tenant turns.
    const perTurn = results.filter((x) => x.run).map((x) => x.seconds / (x.run!.turns.length + 1)).sort((a, b) => a - b);
    if (perTurn.length) console.log(`seconds per turn: median ${perTurn[Math.floor(perTurn.length / 2)].toFixed(1)}, max ${perTurn.at(-1)!.toFixed(1)}`);
    for (const { s, run, error } of results) {
      console.log(`\n── ${s.category} · ${s.id}${error ? ` — error: ${error}` : ""}`);
      for (const e of s.requirements) console.log(`   expect: ${e}`);
      if (!run) continue;
      for (const t of run.turns) console.log(`   TENANT: ${t.tenant}\n   AGENT:  ${t.reply.replace(/\n+/g, " ")}\n           recorded ${JSON.stringify(t.extracted)} → ${t.status}`);
      out.push({ attempt: r + 1, id: s.id, run });
    }
  }
  console.log(`\n${out.length} transcripts, ~$${spent.toFixed(3)}`);
  const file = arg("out");
  if (file) writeFileSync(file, JSON.stringify(out, null, 2));
}

main().catch((err) => { console.error(err); process.exit(1); });
