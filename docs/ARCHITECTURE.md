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

This engine (`app/api/generate-property/route.ts` & `app/api/generate-fields/route.ts`) takes a plain English prompt and existing state, outputting a precise JSON schema.

### 4.1. Clarification Preflight (Call 1)
Before generating a proposal, the UI calls `/api/clarify-prompt` to ask the AI if the prompt lacks crucial context (e.g., "What is the minimum income?"). If the landlord answers, the answers are appended to the generation prompt.

### 4.2. Schema Generation (Call 2)
The prompt + existing state is sent to `/api/generate-property` or `/api/generate-fields` (for targeted edits). The AI generates a structured proposal (`newFields`, `questions`, `deletedQuestionIds`, `variables`, `links`, `aiInstructions`).

### 4.3. Orphan Field Repair
The server strictly validates the AI's JSON. If the AI referenced a `fieldId` in a branch but forgot to define it in `newFields`, the server catches the "orphan" and runs a fallback repair prompt to generate the missing field definition. The generation is then retried with the repaired fields.

### 4.4. Review & Apply
The UI presents a modal (`RuleProposalModal.tsx`). If the landlord accepts, the engine's `applyProposal` merges the changes via a strict algorithm:
- Validates unique Field IDs and Enum Options.
- Recursively deletes/upserts Questions and Branches.
- Deep merges Variables and Link updates.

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
