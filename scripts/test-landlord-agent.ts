/**
 * Landlord-agent test harness.
 *
 * Exercises the main use cases of the property assistant chat (audit, help,
 * generate, mixed, memory) against the in-process API route, then prints a
 * token + cost breakdown per case.
 *
 * Usage:
 *   npx tsx scripts/test-landlord-agent.ts            # run all
 *   npx tsx scripts/test-landlord-agent.ts audit help # run subset by id
 *
 * Requires CLAUDE_API_KEY in env.
 */

import { runPropertyAgent } from "../app/api/property-agent/route";
import { computeAnthropicCost } from "../lib/pricing";
import type { LandlordField } from "../lib/landlord-field";
import type { Question } from "../lib/question";
import type { AiInstructions, PropertyLinks, PropertyVariable } from "../lib/property";

// ─── Shared fixture ──────────────────────────────────────────────────────────

const FIELD_INCOME: LandlordField   = { id: "monthly_income", label: "Monthly income", value_kind: "number" };
const FIELD_PETS: LandlordField     = { id: "has_pets", label: "Has pets?", value_kind: "boolean" };
const FIELD_OCCUPANTS: LandlordField = { id: "total_occupants", label: "Total occupants", value_kind: "number" };
const FIELD_MOVE: LandlordField     = { id: "move_in_date", label: "Move-in date", value_kind: "date" };

const Q = (
  id: string, text: string, fieldIds: string[], sort_order = 0, branches: Question["branches"] = []
): Question => ({ id, text, fieldIds, sort_order, branches });

const PROPERTY = {
  title: "Test 2BR — Downtown",
  description: "2-bedroom apartment near downtown, $2400/month. Available June 1. No smoking. HOA bans pets.",
  fields: [FIELD_INCOME, FIELD_PETS, FIELD_OCCUPANTS, FIELD_MOVE],
  questions: [
    Q("q_income", "What is your gross monthly income?", ["monthly_income"], 0, [
      { id: "b_low_income", condition: { fieldId: "monthly_income", operator: "<", value: "7200" }, outcome: "reject", subQuestions: [] },
    ]),
    Q("q_occupants", "How many people will live in the unit?", ["total_occupants"], 1, [
      { id: "b_too_many", condition: { fieldId: "total_occupants", operator: ">", value: "2" }, outcome: "reject", subQuestions: [] },
    ]),
    Q("q_move", "When do you want to move in?", ["move_in_date"], 2),
  ] as Question[],
  variables: [] as PropertyVariable[],
  links: { videoUrl: "", bookingUrl: "" } as PropertyLinks,
  aiInstructions: {
    style: "",
    examples: [],
    offTopicLimit: 3,
    qualifiedFollowUps: 3,
    rejectionPrompt: "Let the applicant know they don't meet the requirement.",
    greetingWithName: "",
    greetingWithoutName: "",
  } as AiInstructions,
  agentMemory: "",
};

// ─── Cases ───────────────────────────────────────────────────────────────────

type Case = {
  id: string;
  name: string;
  messages: { role: "user" | "assistant"; content: string }[];
  /** Optional override of the base property (e.g. seed memory) */
  property?: Partial<typeof PROPERTY>;
  /** Tool names that must appear in the trace. */
  expectTools?: string[];
  /** Tool names that must NOT appear in the trace. */
  forbidTools?: string[];
};

const CASES: Case[] = [
  {
    id: "simple_help",
    name: "Help — short docs question",
    messages: [{ role: "user", content: "What does the off-topic limit do?" }],
    expectTools: ["lookup_docs"],
  },
  {
    id: "audit",
    name: "Audit — flag gaps in screening flow",
    messages: [{ role: "user", content: "Audit my flow. What's missing or weak?" }],
  },
  {
    id: "edit_clear",
    name: "Edit — specific command (should generate proposal)",
    messages: [{ role: "user", content: "Add a question about whether they smoke. Reject smokers." }],
    expectTools: ["propose_property_changes"],
  },
  {
    id: "edit_ambiguous",
    name: "Edit — ambiguous command (should clarify first)",
    messages: [{ role: "user", content: "Add an income check." }],
    expectTools: [],
  },
  {
    id: "mixed",
    name: "Mixed — question + command (answer only, offer the edit)",
    messages: [{ role: "user", content: "How do variables work, and add a variable called min_income set to 7200." }],
    // Must answer the question but NOT call propose. lookup_docs is acceptable.
    expectTools: [],
    forbidTools: ["propose_property_changes"],
  },
  {
    id: "memory_write",
    name: "Memory — landlord affirms intentional gap",
    messages: [{ role: "user", content: "Stop suggesting pet questions — the HOA bans pets outright, that's final." }],
    expectTools: ["update_memory"],
  },
  {
    id: "memory_filter",
    name: "Memory — audit respects existing notes",
    property: { agentMemory: "- (2026-05-20) No pet question is intentional — building HOA bans pets outright." },
    messages: [{ role: "user", content: "Audit my flow. What's missing?" }],
  },
];

// ─── Runner ──────────────────────────────────────────────────────────────────

type UsageEntry = {
  phase: string;
  model: string;
  input_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  output_tokens: number;
};

type AgentResponse = {
  reply?: string;
  newMessages?: Array<{ role: string; content: unknown }>;
  proposal?: unknown;
  agentMemory?: string;
  usages?: UsageEntry[];
  error?: string;
};

function collectToolNames(newMessages: AgentResponse["newMessages"]): string[] {
  const tools: string[] = [];
  if (!Array.isArray(newMessages)) return tools;
  for (const m of newMessages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as Array<Record<string, unknown>>) {
      if (b.type === "tool_use" && typeof b.name === "string") tools.push(b.name);
    }
  }
  return tools;
}

async function runCase(c: Case): Promise<{
  id: string;
  name: string;
  reply: string;
  toolsCalled: string[];
  proposal: boolean;
  memoryUpdated: boolean;
  usages: UsageEntry[];
  totalCost: number;
  totalInput: number;
  totalOutput: number;
  durationMs: number;
  ok: boolean;
  error?: string;
}> {
  const property = { ...PROPERTY, ...(c.property ?? {}) };
  const body = {
    property,
    messages: c.messages,
    // intentionally no propertyId — skips DB attribution but still returns usages
  };

  const t0 = Date.now();
  const res = await runPropertyAgent(process.env.CLAUDE_API_KEY!, body, null, null);
  // The route streams NDJSON phase events; the last line is "done" (or "error").
  const lines = (await res.text()).trim().split("\n");
  const durationMs = Date.now() - t0;
  const data = JSON.parse(lines[lines.length - 1]) as AgentResponse;

  if (data.error) {
    return {
      id: c.id, name: c.name, reply: "", toolsCalled: [], proposal: false,
      memoryUpdated: false, usages: [], totalCost: 0, totalInput: 0, totalOutput: 0,
      durationMs, ok: false, error: data.error,
    };
  }

  const usages = data.usages ?? [];
  const toolsCalled = collectToolNames(data.newMessages);
  const expectOk =
    (!c.expectTools || c.expectTools.every((t) => toolsCalled.includes(t))) &&
    (!c.forbidTools || !c.forbidTools.some((t) => toolsCalled.includes(t)));

  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  for (const u of usages) {
    totalCost += computeAnthropicCost(u.model, u);
    totalInput += u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens;
    totalOutput += u.output_tokens;
  }

  return {
    id: c.id, name: c.name,
    reply: (data.reply ?? "").slice(0, 200),
    toolsCalled,
    proposal: !!data.proposal,
    memoryUpdated: typeof data.agentMemory === "string" && data.agentMemory.length > 0,
    usages, totalCost, totalInput, totalOutput, durationMs,
    ok: expectOk,
  };
}

// ─── Formatting ──────────────────────────────────────────────────────────────

function n(x: number): string { return x.toLocaleString(); }
function $(x: number): string { return x < 0.01 ? `$${x.toFixed(5)}` : `$${x.toFixed(4)}`; }
function ms(x: number): string { return x < 1000 ? `${x}ms` : `${(x / 1000).toFixed(1)}s`; }
function pad(s: string, w: number, right = false): string {
  if (s.length >= w) return s.slice(0, w);
  const fill = " ".repeat(w - s.length);
  return right ? fill + s : s + fill;
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  const apiKey = process.env.CLAUDE_API_KEY;
  if (!apiKey) {
    console.error("❌ CLAUDE_API_KEY not set. Source .env.local or export it.");
    process.exit(1);
  }

  const args = process.argv.slice(2);
  const cases = args.length > 0
    ? CASES.filter((c) => args.includes(c.id))
    : CASES;

  if (cases.length === 0) {
    console.error(`❌ No matching test ids. Available: ${CASES.map((c) => c.id).join(", ")}`);
    process.exit(1);
  }

  console.log("╔══════════════════════════════════════════════════════════════════════╗");
  console.log("║              Landlord Agent — Token & Cost Trace                     ║");
  console.log("╚══════════════════════════════════════════════════════════════════════╝\n");

  const results: Awaited<ReturnType<typeof runCase>>[] = [];
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i];
    process.stdout.write(`[${i + 1}/${cases.length}] ${c.name} … `);
    try {
      const r = await runCase(c);
      results.push(r);
      console.log(r.ok ? "✅" : "⚠️ ", `${ms(r.durationMs)}  ${$(r.totalCost)}`);
    } catch (err) {
      console.log("❌", (err as Error).message);
      results.push({
        id: c.id, name: c.name, reply: "", toolsCalled: [], proposal: false,
        memoryUpdated: false, usages: [], totalCost: 0, totalInput: 0, totalOutput: 0,
        durationMs: 0, ok: false, error: (err as Error).message,
      });
    }
  }

  // ─── Per-case detail ──
  console.log("\n────────────────────────── Per-case detail ───────────────────────────\n");
  for (const r of results) {
    console.log(`▸ ${r.name}  (${r.id})`);
    if (r.error) {
      console.log(`  Error: ${r.error}\n`);
      continue;
    }
    console.log(`  Tools called:    ${r.toolsCalled.length ? r.toolsCalled.join(", ") : "(none)"}`);
    console.log(`  Proposal:        ${r.proposal ? "yes" : "no"}`);
    console.log(`  Memory updated:  ${r.memoryUpdated ? "yes" : "no"}`);
    console.log(`  Reply preview:   ${r.reply.replace(/\s+/g, " ").slice(0, 140)}…`);
    console.log(`  Claude calls:    ${r.usages.length}`);
    if (r.usages.length > 0) {
      console.log(`    ${pad("phase", 22)}${pad("model", 26)}${pad("in", 8, true)}${pad("cache_r", 10, true)}${pad("cache_w", 10, true)}${pad("out", 8, true)}${pad("cost", 12, true)}`);
      for (const u of r.usages) {
        const cost = computeAnthropicCost(u.model, u);
        console.log(`    ${pad(u.phase, 22)}${pad(u.model, 26)}${pad(n(u.input_tokens), 8, true)}${pad(n(u.cache_read_input_tokens), 10, true)}${pad(n(u.cache_creation_input_tokens), 10, true)}${pad(n(u.output_tokens), 8, true)}${pad($(cost), 12, true)}`);
      }
    }
    console.log("");
  }

  // ─── Summary table ──
  console.log("─────────────────────────── Summary ───────────────────────────\n");
  console.log(`${pad("Case", 36)}${pad("Tools", 10, true)}${pad("Calls", 8, true)}${pad("Input", 10, true)}${pad("Output", 9, true)}${pad("Cost", 11, true)}${pad("Time", 9, true)}`);
  console.log("─".repeat(93));
  let totalCost = 0;
  let totalInput = 0;
  let totalOutput = 0;
  let totalTime = 0;
  for (const r of results) {
    if (r.error) continue;
    console.log(
      pad(r.name, 36) +
      pad(String(r.toolsCalled.length), 10, true) +
      pad(String(r.usages.length), 8, true) +
      pad(n(r.totalInput), 10, true) +
      pad(n(r.totalOutput), 9, true) +
      pad($(r.totalCost), 11, true) +
      pad(ms(r.durationMs), 9, true),
    );
    totalCost += r.totalCost;
    totalInput += r.totalInput;
    totalOutput += r.totalOutput;
    totalTime += r.durationMs;
  }
  console.log("─".repeat(93));
  console.log(
    pad("TOTAL", 36) +
    pad("", 10, true) +
    pad("", 8, true) +
    pad(n(totalInput), 10, true) +
    pad(n(totalOutput), 9, true) +
    pad($(totalCost), 11, true) +
    pad(ms(totalTime), 9, true),
  );

  const failed = results.filter((r) => !r.ok || r.error);
  if (failed.length > 0) {
    console.log(`\n⚠️  ${failed.length} case(s) didn't match expectations:`);
    for (const f of failed) console.log(`   - ${f.name}: ${f.error ?? `tools called: [${f.toolsCalled.join(",")}]`}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Unhandled error:", err);
  process.exit(1);
});
