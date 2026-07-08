# Planned work: deterministic jump-state solver & generation cost reduction

Status: **not implemented** — detailed specs for two follow-ups agreed during the
2026-07-07 question-flow review. Items 1–3 from that review (ops-based generation,
strict-tool repair loop, proposal-time behavioral verification) are implemented on
branch `qflow-streamline`; this doc covers items 4–5.

---

## 4. Replace the jump-state LLM with a deterministic constraint solver

### Why

`app/api/property/test-jump-state/route.ts` currently makes 1–2 Sonnet calls
(initial `fix_fields` generation + a targeted retry) to produce an answers map that
routes the deterministic walker to a target question/branch. But the constraints it
builds are **conjunctions of single-field comparisons over a flat schema** — exactly
the class of problem an interval/domain solver handles perfectly. A solver is exact
(no "walker mismatch" diagnostics case), instant, free, and can *prove*
unsatisfiability instead of failing after two attempts.

### Where

New module: `lib/testing/constraint-solver.ts`. The route keeps its request/response
shape (`JumpResponse`, `FieldFailure`, `JumpDiagnostics`) so `PropertyTestLab.tsx`
is untouched; only the middle of the POST handler changes.

### Input

Reuse the existing constraint compiler in the route (the code that walks the path
and emits `Constraint[] = { questionId, requiredFieldIds, satisfy?, avoid[], isTarget,
targetTakesBranch }` with branch values pre-resolved via `resolveExpression`).
That part is already deterministic and correct — keep it.

### Algorithm

Per field, maintain a domain, then intersect constraints:

1. **Collect per-field predicates.** For each constraint step:
   - `satisfy` → predicate must be TRUE for its fieldId.
   - each `avoid` → predicate must be FALSE for its fieldId (i.e. negate it).
   - non-target `requiredFieldIds` → field must be SET (any in-domain value).
   - target step (pause goal) → its requiredFieldIds must be UNSET; record as
     `forbidden` set. Conflict if a forbidden field also carries a must-be-set
     predicate → immediately report unsatisfiable with the two conflicting steps.

2. **Domain representation by value_kind:**
   - `boolean`: subset of {true, false}. `== v` keeps {v}; negated `== v` keeps the
     complement; `!=` mirrors.
   - `enum`: subset of the field's options (case-insensitive compare like
     `isValidExtraction`). `==`/`!=` and negations are set ops.
   - `number`: interval set (list of disjoint `[lo, hi]` with open/closed ends).
     `>= x` → `[x, +inf)`; negated `>= x` → `(-inf, x)`; `== x` → `[x,x]`; negated
     `== x` → split interval. Pick a witness: prefer the bound itself for closed
     ends (`>= 3000` → `3000`), `bound ± 1` for open ends (`> 3000` → `3001`;
     use `± 0.01`-style step only if the field has seen decimal literals — integers
     read better in the test chat). If domain is a finite union, pick from the
     leftmost non-empty interval.
   - `date`: identical to number over epoch days; parse condition values with
     `Date.parse`, emit witnesses as `YYYY-MM-DD`. `> d` → `d + 1 day`, `< d` →
     `d − 1 day`.
   - `text`: only `==`/`!=` exist. `== v` → {v}; `!= v` / negated `==` → generate
     any distinct string (e.g. `"other"` or `v + "_x"`). Free otherwise → a neutral
     placeholder (`"Test value"`)— cosmetics handled in the optional flavor pass.

3. **Emptiness = proven unsatisfiable.** If any field's domain intersects to ∅,
   return `ok:false` with a `FieldFailure` per conflicting predicate pair —
   populate `requirement` with BOTH sides ("must be >= 3000 (branch b2) AND must
   be < 2000 (avoid b5) — impossible"). This is strictly better UX than today's
   "the model tried twice" message: the landlord learns their rules contradict.

4. **Witness extraction + final check.** Pick one value per required field from its
   domain, leave forbidden fields unset, then run the existing
   `checkConstraints` + `checkWalker` as an assertion. If the walker disagrees with
   a satisfiable constraint set, that is a bug in the constraint *compiler* (the one
   thing the solver can't fix) — keep the current walker-mismatch diagnostics path
   for that case only.

### Edge cases to handle

- The same field constrained at multiple steps (e.g. `income >= 3000` to pass Q2's
  reject-avoid AND `income < 5000` to satisfy Q4's followup branch) — this is just
  interval intersection; the current LLM approach flails here.
- `avoid` on a field that is *not* required by any earlier step: leaving it unset
  falsifies the branch — verified in lib/rule-engine.ts: `evalBranchCondition`
  returns false for a simple-field LHS with a missing answer, for every operator
  including `!=`. So "unset" is a valid domain member for avoids on simple
  conditions. EXCEPTION: math-expression LHS (e.g. `income_1 + income_2`)
  substitutes 0 for missing fields and still evaluates — the solver must treat
  missing as 0 in those expressions, not as auto-false.
- Variables in condition values: already resolved to literals by
  `resolveBranchValue` before the solver sees them — keep that.
- `followups` avoid-branches at ancestor levels vs. the branch being descended:
  the constraint compiler already distinguishes satisfy vs avoid; no solver change.

### Optional flavor pass (cheap, skippable)

After solving, optionally one HAIKU_MODEL call: "here is an answers map for a
rental-screening test persona; replace only TEXT field values with realistic ones
(names, employers); do not touch numbers/dates/booleans/enums." Validate the reply
by re-running `checkConstraints`; on any failure, keep the solver values. Gate it
behind a query flag (`realistic: true`) so the test lab default is zero-API-call.

### Cleanup once landed

- Remove `PATCH_TOOL`, `buildInitialPrompt`, `buildRetryPrompt`, both Claude calls
  and their `recordAnthropicUsage` plumbing from the route.
- `JumpDiagnostics.attempts` becomes a single `solver` attempt; keep the shape so
  `JumpFailureBanner` still renders (or simplify the banner in the same PR).
- Add a pure unit script `scripts/test-constraint-solver.ts` (npx tsx): table of
  (fields, constraints, expected witness/unsat) cases, including the multi-step
  same-field intersection case and the missing-answer `!=` semantics case.

Estimated size: ~150 lines solver + ~50 lines route swap + tests.

---

## 5. Generation cost: prompt caching + Sonnet-first model ladder

### Why

Edits currently run Opus 4.8 ($5/$25 per MTok) with a rebuilt-per-call system
prompt. Two independent levers:

### 5a. Prompt caching

- **Restructure the generation system prompt** (post-ops rewrite it is already
  stable-instructions-first): block 1 = fixed instructions + op vocabulary +
  RULE_GENERATION_PROMPT (byte-identical across all calls); block 2 = property
  state (fields/questions/variables). Pass `system` as an array of text blocks and
  put `cache_control: {type: "ephemeral"}` on block 1. `lib/anthropic.ts` already
  types `system: string | SystemBlock[]` — just add `cache_control?` to SystemBlock.
- **Minimum cacheable prefix**: Opus 4.8 = 4096 tokens, Sonnet 5 = 2048. Measure
  block 1 once with `POST /v1/messages/count_tokens`; if the instruction block is
  under the minimum, extend the breakpoint to cover block 2's stable prefix
  (fields rarely change between iterations either) or accept no caching on Opus.
- **Also cache the landlord-agent system blocks** in
  `lib/property-agent-utils.ts buildSystemBlocks()` — the agent loop re-sends the
  full property schema on every iteration of the tool loop AND every chat turn;
  this is the highest-traffic prefix in the app. Put the breakpoint after the
  static instruction part, before MEMORY/DESCRIPTION (which change rarely) — or
  after them with a second breakpoint (max 4 per request).
- **Verify**: log `usage.cache_read_input_tokens` (already have onUsage/
  recordAnthropicUsage plumbing — add the cache fields to the recorded metadata)
  and check it's non-zero on the second edit within 5 minutes. If zero, diff the
  rendered prompt bytes between two calls: usual invalidators are timestamps and
  unsorted JSON (`JSON.stringify` of variables is insertion-ordered — make the
  state rendering deterministic: sort fields/questions/variables by id before
  rendering).
- **Do NOT** put per-request content (the landlord's message, generationAttempt
  markers) before the breakpoint.

Economics: cache reads ≈ 0.1× input, writes 1.25×; break-even at the second call
within the 5-minute TTL — exactly the landlord-iterating-on-edits pattern.

### 5b. Sonnet-first ladder with deterministic escalation

Prerequisite: items 1–3 landed (ops + repair loop + assertion checks) — they are
what makes failure *detectable* without a human.

- In `generatePropertyProposal`: attempt with `SONNET_MODEL` (claude-sonnet-5,
  $3/$15; intro $2/$10 through 2026-08-31). Run the full validate→repair loop
  (max 2 repairs) INCLUDING the behavioral assertion check from item 3.
- **Escalate to `MODEL` (Opus 4.8) only if** the Sonnet attempt still has op
  validation errors or failed assertions after its repair budget. On escalation,
  include the Sonnet attempt's ops + errors in the Opus prompt ("a previous
  attempt produced these ops with these problems — produce a correct op list"),
  which is cheaper and more reliable than a cold retry.
- Keep `aiInstructions.generationModel === "high"` as a manual override meaning
  "skip the ladder, go straight to Opus", but change its UI copy to "Always use
  the most capable model (slower, ~2× cost)". Default flips to ladder.
- **Telemetry before flipping the default**: `recordAnthropicUsage` already tags
  metadata — add `{ladder_stage: "sonnet"|"opus_escalated", repair_iterations,
  assertion_failures}`. Run both paths for a week; if Sonnet's escalation rate is
  under ~20%, expected cost ≈ 0.8·Sonnet + 0.2·(Sonnet+Opus) ≈ 55–65% cheaper per
  edit even before caching.
- Router/audit/docs paths are untouched (already Haiku/Sonnet-routed in
  property-agent/route.ts).

### Combined expectation

Ops output (smaller completions) + cache reads on iterated edits + Sonnet-first
should take a typical $0.10 Opus edit to the $0.01–0.02 range, with Opus quality
preserved via deterministic escalation.
