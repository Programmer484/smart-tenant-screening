# Smart Tenant Screening Architecture

This document is the single source of truth for the entire Smart Tenant Screening application. It details the complete logic flow, from how landlords configure their properties using AI to how tenants are screened using a strict deterministic rule engine.

## 1. High-Level Architecture

Smart Tenant Screening is built on a modern stack:
- **Next.js (App Router)** for API routes and UI.
- **React** for declarative client components.
- **TailwindCSS** for styling.
- **Supabase** for PostgreSQL persistence and auth.

The system is built on **three primary operational pillars**:
1. **Property Setup Agent (Landlord-Facing):** An interactive AI chatbot that landlords use to design and edit their property's screening logic.
2. **Configuration Generation Engine:** The intelligence that transforms plain text prompts into strict, deterministic JSON schemas.
3. **Screening Chat Engine (Tenant-Facing):** The interview engine that asks tenants questions, extracts data using AI, but routes and rejects applicants using purely deterministic rules.

---

## 2. Core Entities

The system uses four main entities to build a screening chat interview:

### 2.1. Fields (`lib/landlord-field.ts`)
The atomic data points to store. The system strictly uses a **FLAT SCHEMA** — no arrays, lists, or nested objects.
Types: `text`, `number`, `date`, `boolean`, `enum`.
*Rule:* Represent N items as N separate numbered fields (e.g., `occupant_2_name`). Occupant 1 is always the applicant.

### 2.2. Questions & Branches (`lib/question.ts`)
The interview flow. A single question can collect multiple fields (max 3 by default).
Questions can have **branches** that conditionally trigger based on the fields collected.
Branch outcomes:
- `continue`: normal flow.
- `followups`: triggers sub-questions.
- `reject`: hard disqualification.

### 2.3. Variables (`lib/property.ts`)
Reusable key-value pairs (e.g., `monthly_rent`, `availability_date`) defined by the landlord. These can be referenced in Question text or Branch conditions via `{{key}}` syntax.

### 2.4. Rule Engine (`lib/rule-engine.ts`)
Evaluates branch conditions against tenant answers.
- Valid operators for Number/Date: `==`, `!=`, `>`, `>=`, `<`, `<=`
- Valid operators for Boolean/Text/Enum: `==`, `!=`

---

## 3. Property Setup Agent (Landlord Flow)

The Landlord Property Agent (`app/api/property-agent/route.ts` & `lib/property-agent-utils.ts`) acts as the interactive setup assistant.

### Logic Flow:
1. **Context Construction:** On every message, the server constructs a system prompt containing the property's current state (title, description, existing fields, variables, and question tree).
2. **Model Routing:** 
   - Simple chats ("Hi") or documentation questions are routed to the cheaper/faster **Haiku** model.
   - Complex setup requests ("Add an income check rule") are routed to the **Sonnet/Opus** model.
3. **Tool Execution Loop:** The model can invoke the following tools in a loop:
   - `lookup_docs`: Retrieve knowledge from `lib/docs-content.ts`.
   - `propose_property_changes`: Draft a structured configuration change using the Generation Engine.
   - `update_memory`: Save persistent notes to `property.agentMemory` so the agent remembers durable facts across sessions.
4. **Client State Update:** The result is returned to the UI (`PropertyAgentChat.tsx`), where the landlord reviews the proposed schema changes and applies them to the local React state.

---

## 4. Configuration Generation Engine

This engine (`app/api/generate-property/route.ts` & `app/api/generate-fields/route.ts`) takes a plain English prompt and existing state, and produces a proposal. Rather than asking the model for a whole-document JSON blob, generation is **operation-based**: the model emits a list of small, validated edits (`lib/proposal-ops.ts`) that are applied transactionally, and a server-side validate→repair loop surfaces errors back to the model instead of silently dropping bad output.

### 4.1. Conversational Clarification
There is no separate preflight route. When the request is ambiguous, the Property Setup Agent (§3) simply asks the landlord a clarifying question in the chat loop and waits — it only calls `propose_property_changes` (which drives this engine) once it has enough context.

### 4.2. Operation Vocabulary (`lib/proposal-ops.ts`)
The model targets a strict tool named `propose_operations` whose input is an ordered `operations` array. The op vocabulary (discriminated on `op`) covers every mutation:
`add_field`, `update_enum_field`, `delete_field`, `add_question`, `update_question`, `delete_question`, `add_branch`, `update_branch`, `delete_branch`, `set_variable`, `delete_variable`, `set_links`, `set_ai_instructions`, and `note_to_user` (a single friendly summary shown to the landlord).

The tool is declared with `strict: true` and `tool_choice` forced to the tool, so the model returns schema-valid structured input rather than free text. Key transforms:
- `stateFromInput(...)` normalizes the incoming flat state (assigning stable ids to existing branches so ops can target them) into a `ProposalState`. The system prompt is rendered **from that state** (stable instructions first, volatile state last, to prepare for prompt caching).
- `applyOps(state, ops)` deep-clones the state and applies ops **in order** (so a later op can reference something an earlier op created, e.g. `add_field` then `add_question`). Every op is validated with the *same* checks used elsewhere (`validateBranchCondition`, enum/operator rules, field-reference and `{{variable}}` resolution, max-fields-per-question). Invalid ops are returned as machine-readable `OpError`s; a final referential-integrity sweep catches breakage introduced by deletions.
- `diffToResult(before, after)` converts the two states back into the legacy `GeneratePropertyResult` shape (`newFields`, `fieldUpdates`, `deletedFieldIds`, `questions` upserts, `deletedQuestionIds`, `variables`, `links`, `aiInstructions`, `notesToUser`), so `lib/apply-proposal.ts`, `RuleProposalModal.tsx`, and the property-agent route are unchanged.

### 4.3. Validate → Repair Loop
`runOpsGeneration()` calls the model, runs `applyOps`, and if any errors remain sends them back as a `tool_result` (`is_error: true`) instructing the model to re-emit **only** corrected/additional ops (the ops that already applied cleanly are kept as committed state). This repeats up to **2 repair iterations**. If errors still remain, generation **throws** with the numbered error list — surfaced to the landlord as a generation failure — rather than silently dropping invalid branches or fields. (This replaces the old whole-document JSON parsing, `repairJson`, the orphan-field repair second call, and `sanitizeQuestions`' silent branch-dropping in these routes; `sanitizeQuestions` remains exported for other callers.)

The loop also accepts an **extra-validation hook** so failures beyond op validity can be fed back into the same repair cycle. It is exposed on `GeneratePropertyInput` as:
```ts
extraValidation?: (result: GeneratePropertyResult) => string[]
```
It runs each iteration once the ops apply cleanly; any strings it returns are treated as feedback and re-drive the model (within the 2-iteration budget). A follow-up slice uses this to feed *behavioral assertion failures* back into generation. `generate-fields` reuses the same `runOpsGeneration` loop, scoped to fields/questions/variables, and still returns `{ ok, newFields, questions, deletedQuestionIds }` (its max-fields limit is now a normal validation error inside the loop).

### 4.4. Review & Apply
The UI presents a modal (`RuleProposalModal.tsx`). If the landlord accepts, the engine's `applyProposal` merges the changes via a strict algorithm:
- Validates unique Field IDs and Enum Options.
- Recursively deletes/upserts Questions and Branches.
- Deep merges Variables and Link updates.

**Branches replace-vs-preserve semantics.** An upserted question (`UpsertQuestion` in `lib/apply-proposal.ts`) has an *optional* `branches` field so "undefined vs `[]`" is representable. An explicitly-provided array (**including empty**) REPLACES the target question's branches; `branches: undefined` PRESERVES them. This makes "delete all branches from a question" stick — the ops differ always emits explicit arrays on updated questions, so generated proposals always replace. The same rule is applied by both `applyProposalToProperty` (server baseline) and the client Accept path in `app/(dashboard)/property/[id]/page.tsx`.

**What changes for applicants (behavioral diff).** The modal renders a compact, client-side **behavioral diff** (`lib/testing/behavioral-diff.ts`, `computeBehavioralDiff`). It derives the "after" state by applying the proposal to a *copy* of the current state via `applyProposalToProperty` (nothing is mutated), then enumerates every terminal path through both trees (`enumeratePaths`) to surface, most prominently, **reject paths added/removed** (rendered with field labels and resolved variable values, e.g. `Has Pets == true → rejected: "We do not allow pets."`), plus questions added/removed/reordered in walk order and branch-outcome flips on surviving branches. If path enumeration hits its cap the section shows a "coverage incomplete" badge. Rendering helpers (`renderConditionRef`, `renderRejectPath`, `renderOutcomeChange`) are kept separate from computation so the UI can style the pieces.

### 4.5. Acceptance Verification
Proposal generation includes a deterministic **acceptance-verification** pass so the generated flow is checked against the landlord's stated intent before they ever see it. It is wired inside `generatePropertyProposal`, so every caller (the direct route and the property-agent tool) benefits.

- **Generate once (Haiku).** After the *first* clean ops application (via `runOpsGeneration`'s `onFirstApply` hook), one `HAIKU_MODEL` call targets a strict `generate_acceptance_checks` tool (`lib/testing/acceptance-checks.ts`). Its input is the landlord's edit description plus the compact PROPOSED schema (fields + questions); its output is 0–4 assertions `{ answers: Record<fieldId,string>, expect: "qualified" | "rejected", note }`. The prompt asks it to assert only outcomes the request clearly implies (income thresholds, pet rejections, date windows). The Haiku usage is recorded through the existing `onUsage` callback. The whole step is wrapped in try/catch: if the Haiku call fails, generation proceeds with **no** assertions — verification must never break generation.
- **Sanitize deterministically.** `sanitizeAssertions` drops any assertion referencing an unknown field id, a value failing `isValidExtraction` for the field's kind, an empty answers map, or an invalid `expect`. A bad assertion can therefore never produce a false failure.
- **Verify via `extraValidation` → repair loop.** Each surviving assertion is run with `walkWithAnswers` against the PROPOSED tree. A mismatch produces a feedback string like `Acceptance check failed: with answers {monthly_income: "2000"} expected rejected but walker ended qualified (note: "…")`, returned from the `extraValidation` hook so the repair loop re-drives the model within the normal 2-iteration budget. Assertions that end `pending` are inconclusive and skipped.
- **Warning semantics (never throw).** Op-validation errors still throw after budget exhaustion. Assertion failures do **not**: `runOpsGeneration` returns leftover soft `extraValidation` feedback as `warnings` instead of throwing when no op errors remain. The final authoritative pass/fail is attached to `GeneratePropertyResult.acceptanceChecks`; the modal surfaces any failing ones as a visible warning banner ("The generated flow may not match your intent: …").

---

## 5. Tenant Screening Chat Engine

This engine (`app/api/chat/route.ts`, `lib/chat-engine.ts`) conducts the tenant interview. The AI does **NOT** make the final qualification decision; it only extracts data. The deterministic Rule Engine evaluates the data.

### Logic Flow:
1. **State Normalization:** The applicant's chat history and the property configuration are sent to the server. Counters (`offTopicCount`, `qualifiedFollowUpCount`) are loaded from Supabase.
2. **Data Extraction (AI):** The system calls Claude using the `extract_fields` tool to pull concrete data points (e.g., `{"fieldId": "monthly_income", "value": "5000"}`).
3. **Validation (Deterministic):** The server strictly validates the extracted values against the `value_kind` (Number, Date, Boolean, Enum). Invalid values are dropped.
4. **Tree Traversal (Deterministic):** The system (`walkTree` in `lib/chat-engine.ts`) evaluates the validated answers against the Question Tree:
   - Evaluates the current question. If missing fields remain, the AI is prompted to ask follow-up questions.
   - If fields are complete, the Rule Engine (`lib/rule-engine.ts`) evaluates Branch conditions.
   - Branch outcomes dictate the next step: `continue`, `followups` (recurse into sub-questions), or `reject`.
5. **Counters & Lifecycle:**
   - **In Progress:** Default state.
   - **Rejected:** Triggered by a `reject` branch or hitting the `offTopicLimit`.
   - **Qualified:** Reached when all required questions are complete and rules pass.
   - **Completed:** Reached when a qualified applicant exhausts their `qualifiedFollowUps` allowance or follow-ups are disabled.
6. **Response Generation (AI):** Based on the traversed tree state (Pending Question, Rejected, or Qualified), the system builds a strict dynamic system prompt telling Claude exactly what to ask next. Claude calls `screen_response` to write the visible reply.
7. **Persistence:** The session, statuses, counters, and updated answers are persisted to Supabase.

---

## 6. Expressions and Variable Math

Branch conditions and question text can use dynamic variable expressions evaluated deterministically at runtime by `resolveExpression()` in `lib/rule-engine.ts`.

Syntax:
- `{{key}}` → the variable's current value
- `{{key}} + N` → value plus N (days for dates, numeric offset for numbers)
- `{{key}} - N` → value minus N
- `{{key}} * N` → value multiplied by N (numbers only)

Example:
If `availability_date` is `2026-07-01`, a branch condition with `{ "fieldId": "move_in_date", "operator": "<", "value": "{{availability_date}} - 30" }` will resolve the comparison value to `2026-06-01`.

*Grammar Bonus:* In question text, the system replaces `{{availability_date + 15}}` with the calculated date string, producing grammatically perfect sentences when resolved.
