# Planned work: deterministic jump-state solver & generation cost reduction

Open implementation work from the July 2026 question-flow review.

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

### 5a. Cache the inner generation prompt

Split the property generator’s system string into text blocks. Mark the reusable instructions and operation vocabulary with an ephemeral cache breakpoint and keep the changing property state after it. Measure the eligible prefix for each configured model. Verify a cache read on a repeated edit using the cache-token counters already recorded by the landlord-chat path.

### 5b. Escalate after unsuccessful repairs

When default Sonnet generation exhausts its repair budget with structural errors or failed behavioral checks, pass its operations and diagnostic feedback to Opus. Preserve the high setting as a direct Opus override and explain that choice in the settings UI.

Record the actual model, escalation stage, repair count, and assertion failures. Compare total cost per edit, escalation rate, and remaining failures across representative requests before enabling automatic escalation by default.
