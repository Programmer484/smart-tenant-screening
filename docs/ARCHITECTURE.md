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
2. **Data Extraction (AI):** The system calls Claude (Haiku) using the `extract_fields` tool to pull concrete data points (e.g., `{"fieldId": "monthly_income", "value": "5000"}`). The greeting turn skips this call entirely (`skipExtraction: true` — a synthetic "(new conversation …)" prompt has nothing to extract), as does the landlord test-lab's opening turn.
3. **Normalization + Validation (Deterministic):** Each raw extraction is first passed through `normalizeExtraction` (`lib/chat-engine.ts`) — conservatively coercing values toward their `value_kind` (strip `$`/`€`/`£`/commas and `/mo` suffixes and expand a trailing `k` for numbers, map yes/no synonyms for booleans, canonicalize enum spellings ignoring punctuation/whitespace, trim text) — then validated with `isValidExtraction`. Values that **still** fail validation are not silently dropped: they are collected into `invalidExtractions` (`{fieldId, label, attempted, kind}`), returned in the JSON response, and fed into the response call's turn context so the AI asks the applicant to clarify with a specific value instead of blindly re-asking.
4. **Tree Traversal (Deterministic):** The system (`walkTree` in `lib/chat-engine.ts`) evaluates the validated answers against the Question Tree:
   - Evaluates the current question. If missing fields remain, the AI is prompted to ask follow-up questions.
   - If fields are complete, the Rule Engine (`lib/rule-engine.ts`) evaluates Branch conditions.
   - Branch outcomes dictate the next step: `continue`, `followups` (recurse into sub-questions), or `reject`.
5. **Counters & Lifecycle:**
   - **In Progress:** Default state.
   - **Rejected:** Triggered by a `reject` branch or hitting the `offTopicLimit`.
   - **Qualified:** Reached when all required questions are complete and rules pass.
   - **Completed:** Reached when a qualified applicant exhausts their `qualifiedFollowUps` allowance or follow-ups are disabled.
6. **Response Generation (AI):** Based on the traversed tree state (Pending Question, Rejected, or Qualified), the system tells Claude exactly what to ask next via the per-turn context (see below), and Claude calls `screen_response` to write the visible reply.
7. **Persistence:** The session, statuses, counters, and updated answers are persisted to Supabase.

### Prompt Structure & Prompt Caching

Anthropic prompt caching is prefix-based (render order: tools → system → messages), so anything that changes every turn invalidates the message-history cache downstream of it. Both Claude calls are therefore split into a **stable system prompt** and a **per-turn dynamic block**, built by `lib/chat-engine.ts`:

- **`buildStableSystemPrompt(...)`** produces a system prompt that is byte-identical across every turn of a session for a given property config. It contains persona/grounding, the `FIELD SCHEMA` (field ids/kinds/options **without** current answer values), the `INTERVIEW QUESTIONS` list (question text interpolated, **without** per-turn ✅/❌ status), reference `LINKS`, a single authoritative `STYLE` block (previously duplicated as a `STYLE` block plus a `CRITICAL STYLE ENFORCEMENT` bullet), examples, and general rules. It is deterministically ordered (questions sorted by `sort_order`). The `"extract"` variant is a leaner schema + extraction-rules prompt for the Haiku call; the `"respond"` variant is the full persona/style prompt. The two calls use different models and never share a cache — the win is per-call-type **across turns**.
- **Per-turn context** is delivered as a trailing text block appended to the **last user message** (its content becomes `[originalText, <screening_state>…</screening_state>]`), never in the system prompt. `buildTurnContext(...)` (respond) carries current field values + completion status, the next-action instruction (NEXT QUESTION / FOLLOW-UP REQUIRED / rejection / done), the rejection/qualified/off-topic `responseContext`, and any invalid-extraction clarification lines. `buildExtractTurnContext(...)` (extract) carries the already-captured / still-missing field state.
- **Cache breakpoints** (`cache_control: {type: "ephemeral"}`, supported in `lib/anthropic.ts`, max 4/request): one on the single stable-system block, one on the last content block of the last message (the standard multi-turn incremental pattern). Minimum cacheable prefixes (Haiku 4.5 = 4096 tokens, Sonnet 5 = 2048) mean short chats may not cache on Haiku; the marker is silently ignored in that case.
- **Cache effectiveness** is recorded: `recordAnthropicUsage` (`lib/usage-recorder.ts`) writes `cache_read_input_tokens` / `cache_creation_input_tokens` into both the dedicated `usage_events` columns and the event `metadata` when present on the API response usage object.

### Respond-Call Model Selection

The response (phase 2) call runs `ai.tenantChatModel === "high" ? MODEL : SONNET_MODEL` — i.e. **Sonnet by default**, Opus only when the landlord picks "high". The route passes this model explicitly on the respond call so the runtime model agrees with what `recordAnthropicUsage` attributes for the `"respond"` phase. (Previously the call omitted `model` and silently ran the default Opus regardless of the setting, while usage was recorded as Sonnet unless the setting was "high" — the model and its billing attribution now match.) The extraction (phase 1) call still runs `HAIKU_MODEL`.

### Response Streaming (NDJSON)

The tenant-facing reply can stream so the applicant watches it render instead of waiting through two sequential model calls. The client (`app/chat/[slug]/page.tsx` `send()`) sends `stream: true`; the route runs the extraction call + `walkTree` exactly as in the non-streaming path (unstreamed), then streams **only** the respond call.

- **Eager tool streaming.** `RESPOND_TOOL` carries `eager_input_streaming: true` (a sibling field on the tool object, no beta header). This makes `input_json_delta` events arrive eagerly as the `screen_response` tool input is generated. The tool description asks the model to emit `reply` **first**. The field is inert on the non-streaming path, so the `tools` prefix is byte-identical across both paths and prompt caching is unaffected (`stream` is not part of the cached prefix — cache entries become readable once the first response starts streaming).
- **`callClaudeStream` (`lib/anthropic.ts`)** POSTs with `stream: true`, parses the SSE event stream (`message_start` → usage, `content_block_start/_delta/_stop`, `message_delta` → output usage + `stop_reason`, `message_stop`, `error`), and resolves to the same `AnthropicResponse` shape as `callClaude` (tool_use `input` parsed, usage populated). Pre-stream HTTP errors (429/5xx/529) are retried with the same backoff as `callClaude`; a mid-stream `error` event rejects the promise. It exposes an `onInputJsonDelta(fragment)` handler called once per delta with that delta's JSON fragment.
- **Incremental reply extraction (`lib/stream-reply.ts`).** `createReplyExtractor()` returns `{ push(fragment) }`, a pure streaming state machine that consumes the per-delta tool-input JSON fragments and returns the newly-decoded characters of the `reply` string value. It locates the `"reply"` key regardless of key order, decodes JSON string escapes (`\" \\ \/ \n \t \r \b \f \uXXXX`), tolerates any token — including a `\uXXXX` sequence — split across chunk boundaries (it holds an incomplete escape until the next fragment), and stops at the value's unescaped closing quote so later keys never leak. Covered by `scripts/test-stream-reply.ts`.
- **NDJSON protocol** (`Content-Type: application/x-ndjson`): the route returns a `ReadableStream` emitting one JSON object per line — `{"type":"delta","text":"…"}` as reply characters arrive, then exactly one `{"type":"done", …}` carrying the **same payload the non-streaming path returns** (`reply`, `extracted`, `invalidExtractions`, `sessionStatus`, `pendingFields`, `pendingQuestionText`, `debugInfo`). On mid-stream failure it emits `{"type":"error","error":"…"}` and closes. All post-respond logic — `end_conversation` handling, session/message persistence to Supabase, usage recording, and payload construction — runs in a shared `finalizeRespond()` before the `done` line, identical to the non-streaming path. The newly-created-session cookie (`st_session_<propertyId>`, 7d / Path=/ / SameSite=Lax) is set via a `Set-Cookie` header on the streaming `Response` (mirroring `res.cookies.set(...)` on the JSON path).
- **Non-streaming stays byte-for-byte identical.** When `stream` is absent/false the route calls `callClaude` and returns `NextResponse.json(payload)` exactly as before, so the greeting call (`fetchGreeting`, always non-streaming), `PropertyTestLab`, and the `run-chat` dev tests are unchanged. The client also keeps a JSON fallback: if the response `Content-Type` is not NDJSON it parses the body as today, so the server can decline to stream in the future without breaking the client. A stream that errors before `done` drops the partial bubble and shows the existing "Network error — please try again." message.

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
