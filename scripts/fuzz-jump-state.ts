/**
 * Fuzz the Test Lab's "jump to question" solver against real generated flows:
 * every question (pending there) and every reject branch (rejected there) must be
 * reachable, or reported unreachable with a contradiction, never a walker mismatch.
 * Free (no API calls).
 *
 *   npx tsx scripts/fuzz-jump-state.ts flows.json [more.json ...]   (eval-question-flows --out files)
 */
import { readFileSync } from "node:fs";
import { solveJump } from "../app/api/property/test-jump-state/route";
import type { Question } from "../lib/question";
import type { Interview } from "../lib/testing/question-scenarios";

type Step = { questionId: string; branchId?: string };
function targets(qs: Question[], prefix: Step[] = []): Step[][] {
  return [...qs].sort((a, b) => a.sort_order - b.sort_order).flatMap((q) => [
    [...prefix, { questionId: q.id }],
    ...q.branches.filter((b) => b.outcome === "reject").map((b) => [...prefix, { questionId: q.id, branchId: b.id }]),
    ...q.branches.filter((b) => b.outcome === "followups").flatMap((b) => targets(b.subQuestions, [...prefix, { questionId: q.id, branchId: b.id }])),
  ]);
}

const flows = new Map<string, Interview>();
for (const file of process.argv.slice(2)) {
  for (const s of JSON.parse(readFileSync(file, "utf8")).steps) if (s.after) flows.set(JSON.stringify(s.after.questions), s.after);
}
let ok = 0, unsat = 0, mismatch = 0;
for (const flow of flows.values()) {
  for (const path of targets(flow.questions)) {
    const r = solveJump(flow.fields, flow.questions, flow.variables, path);
    if ("error" in r) { mismatch++; console.log("ERROR", r.error, JSON.stringify(path)); continue; }
    if (r.ok) { ok++; continue; }
    if (r.failures.some((f) => f.fieldId === "(walker)")) {
      mismatch++;
      console.log(`MISMATCH ${JSON.stringify(path)}\n   ${r.failures.map((f) => f.requirement).join("; ")}\n   answers ${JSON.stringify(r.lastAnswers)}`);
    } else {
      unsat++;
      console.log(`UNREACHABLE ${JSON.stringify(path)}: ${r.failures.map((f) => `${f.fieldId}: ${f.requirement}`).join("; ")}`);
    }
  }
}
console.log(`\n${flows.size} flows: ${ok} reachable, ${unsat} reported unreachable, ${mismatch} solver/walker mismatches`);
process.exit(mismatch ? 1 : 0);
