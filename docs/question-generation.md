# How question generation works in Smart Tenant Screening

Question generation in this project produces an **executable interview**. A landlord describes what they want to learn or what should happen under a particular condition. The system turns that request into typed fields, tenant-facing questions, and branches. It applies the proposed edits in memory, checks the resulting structure, can simulate applicant outcomes, and shows the landlord what would change. Later, during an interview, application code evaluates the approved branches and selects the next question. The language model helps interpret answers and phrase the conversation. [Question model](../lib/question.ts#L29) · [Generation loop](../app/api/generate-property/route.ts#L224) · [Live interview walker](../lib/chat-engine.ts#L85)

I traced commit `de17fd3` and ran the two offline suites covering proposal operations and behavioral review. **35 checks passed**. I did not run paid model calls or measure production traffic, so the accuracy and token-efficiency discussion below distinguishes mechanisms visible in the code from measured results.

## 1. A concrete example from request to interview

Suppose a landlord asks, *“Ask whether the applicant has pets. If yes, ask what kind and how many.”* This is close to an actual generation test case in the repository. A representative proposal would look like this. [Pet-generation fixture](../lib/testing/aiQuestionTestCases.ts#L34)

| Step | What the generator proposes | Why it matters |
|---|---|---|
| 1 | Add `has_pets` as a boolean, `pet_type` as a descriptive field, and `pet_count` as a number. | The application knows what each answer means and how to validate it. |
| 2 | Add a top-level question such as “Will you be bringing any pets?” linked to `has_pets`. | The wording can change while the stored fact retains its identity. |
| 3 | Attach a branch with the condition `has_pets == true` and outcome `followups`. | The landlord’s “if yes” becomes an executable condition. |
| 4 | Add “What kind of pets will you bring, and how many?” under that branch, linked to `pet_type` and `pet_count`. | Two related facts share a conversational turn. Applicants who answer no skip it. |
| 5 | Return the proposed changes for review. | The landlord can inspect the question, the condition, and the placement of its follow-up before applying it. |

Two details illustrate the architecture. First, if the property already has a pets question, the generator is instructed to reuse that question’s ID and extend it where appropriate. Second, if an applicant volunteers all three facts in one message and extraction captures them, the runtime can see that the follow-up’s fields are already filled and move on. **The authored question describes what needs to be collected. The current answers determine whether it still needs to be asked.** [Question-generation instructions](../lib/question.ts#L9) · [Extraction and routing](../app/api/chat/route.ts#L346) · [Completion logic](../lib/chat-engine.ts#L85)

That example also reveals a limit of the automated checker. The landlord specified a **follow-up**, with no qualification or rejection consequence. The proposal-time acceptance checker expresses expectations as `qualified` or `rejected`. It can reasonably return zero checks for this edit. The tree structure, behavioral preview, generation fixtures, and human review carry more of the verification burden in this case. [Acceptance-check contract](../lib/testing/acceptance-checks.ts#L13) · [Behavioral preview](../lib/testing/behavioral-diff.ts#L173)

## 2. What the generator actually builds

The system separates four things that are easy to conflate in a conversational product.

| Object | Contents | Purpose |
|---|---|---|
| **Field** | An ID, label, and value kind. Supported kinds are text, number, date, boolean, and enum. Enums carry their options. | Defines the fact that can be stored, validated, or compared. |
| **Question** | An ID, wording, linked field IDs, sort order, branches, and an optional `recapture` flag. | Defines how to collect one or more facts and where the question belongs in the interview. |
| **Branch** | An ID, a condition, an outcome, optional subquestions, and an optional custom rejection message. | Defines what happens when an answer satisfies a condition. Outcomes are `continue`, `followups`, and `reject`. |
| **Property variable** | A named property-specific value that questions and conditions can reference. | Lets wording and logic refer to the same configurable value, such as an availability date. |

This structure makes certain errors discoverable. A question can sound perfectly natural while referring to a nonexistent field. A branch can be grammatically clear while using an invalid comparison. A change to a date can leave hard-coded wording out of sync with the rule. Field IDs, explicit operators, and variable references give application code something it can inspect in each case. [Field definitions](../lib/landlord-field.ts#L5) · [Question and branch types](../lib/question.ts#L29) · [Operator and variable grammar](../lib/landlord-rule.ts#L7)

The live walker also gives the tree precise semantics. It visits questions in sort order, finds the **first matching branch** on each question, immediately returns a rejection when specified, and recursively visits matching follow-ups. It then checks whether the question still has missing fields. A `recapture` question is a deliberate exception to ordinary completion rules. It can ask for an updated value even when the same field was filled earlier. Branch order therefore matters whenever conditions overlap. [Live traversal and recapture](../lib/chat-engine.ts#L85)

## 3. How the landlord-facing agent decides what to do

### A small model routes the conversation

The property-agent endpoint first verifies the authenticated user’s relationship to the property, normalizes the messages, and removes old documentation payloads from history. A Haiku call then classifies the conversation into four categories. That classification determines the model for the main conversational turn. [Request setup](../app/api/property-agent/route.ts#L46) · [Router and model selection](../app/api/property-agent/route.ts#L149)

| Classification | Example | Main conversational model |
|---|---|---|
| `EDIT` | “Add a pet-details follow-up.” | Sonnet by default, Opus with the high generation setting |
| `PROPERTY` | “What happens if someone answers yes to pets?” | Sonnet by default, Opus with the high audit setting |
| `DOCS` | “How do I share the interview?” | Haiku |
| `OTHER` | An acknowledgment or simple preference update | Haiku |

The router has a 10-output-token ceiling. It is a **routing hint**. The main conversational call still receives the three tools for proposing changes, looking up docs, and updating memory. Choosing an edit model and deciding that the user has supplied enough information to draft an edit are separate decisions. [Router call and main tool list](../app/api/property-agent/route.ts#L159)

### The conversational agent resolves intent before generation

The main agent sees a compact representation of the property, including active fields, enum options, a recursively summarized question tree, variables, selected settings, and property memory. Its instructions tell it to ask one follow-up when a threshold, date, value, or edge case is unclear. For a message mixing a question and an edit command, it is instructed to answer the question and obtain confirmation on a later turn. These are **prompt-level behaviors**. The route does not independently prove that a request is unambiguous before accepting a proposal tool call. [Agent context and instructions](../lib/property-agent-utils.ts#L54)

This matters for requests such as *“Ask about move-in dates and screen out people who are too early.”* The difficult part is deciding what “too early” means. A validator can establish that `desired_move_in_date < {{availability_date}}` is a well-formed comparison. Only the landlord can establish whether the intended policy allows a grace period or a chance to revise the date. The clarification step addresses a kind of error that type checking cannot catch. [Clarification instructions](../lib/property-agent-utils.ts#L93) · [Date-window generation fixture](../lib/testing/aiQuestionTestCases.ts#L180)

### The generator receives a self-contained assignment

Once the conversation agent decides to draft, it calls `propose_property_changes` with one substantive argument, `prompt`. The tool description explicitly tells it to include all specifics because the generator does not see the chat history. The generator receives that instruction and property state. The outer agent subsequently receives a short result summary, while the structured proposal goes to the client. [Proposal tool contract](../lib/property-agent-utils.ts#L22) · [Delegation and result summary](../app/api/property-agent/route.ts#L246)

This handoff helps explain both efficiency and error propagation. A ten-message negotiation can become one precise instruction for the generator. Conversely, if the conversational agent omits an exception from that instruction, the generator and acceptance-check author can both work from the same incomplete description. The debug trace records the delegated prompt, which makes this failure diagnosable. [Delegated prompt and debug record](../app/api/property-agent/route.ts#L250)

### Drafts accumulate across turns

If the landlord already has an unapproved draft, the server applies it to an in-memory copy of the property before processing the next instruction. If the landlord says *“Also ask how many,”* the agent can work against the pending pets question. The server merges the increment back into the cumulative proposal. It also advances the in-memory baseline after each successful proposal tool call, so two calls within one turn can build on each other. The agent is explicitly told that the pending draft still awaits landlord approval. [Pending-draft setup](../app/api/property-agent/route.ts#L67) · [Incremental merge](../app/api/property-agent/route.ts#L293)

## 4. How the system turns intent into a usable question tree

The property generator assembles its prompt from the field grammar, question-writing rules, condition grammar, edit vocabulary, and a rendering of existing state. Existing fields are shown with their exact IDs, kinds, valid operators, and enum options. Existing questions and variables give the model reference targets. The property-generation path sets a default maximum of **three fields per question**. [Prompt builder](../app/api/generate-property/route.ts#L92) · [Default field limit](../lib/proposal-ops.ts#L32)

Several instructions directly affect the applicant’s experience.

- **Prefer fewer questions about the same topic.** Extend an existing question where practical and preserve its ID. The field cap limits how much can be bundled together.
- **Separate facts with different applicability.** A question about whether pets are present precedes a conditional question about pet details. Shared subject matter alone does not justify asking everyone for every detail.
- **Avoid asking for facts that can be inferred.** If a captured enum value already supplies the fact needed to choose a branch, the generator is instructed to branch on that value.
- **Represent repeating entities with scalar slots.** The field model cannot store arrays of nested objects. The prompt teaches the model to generate numbered fields for repeated entities, to use a specified maximum when available, and otherwise to infer a cap. That fallback is a substantive modeling assumption that deserves review.
- **Use `recapture` deliberately.** If an applicant is allowed to revise an earlier answer, a later question can target the original field and explicitly ask again. This keeps the revised value tied to the same fact.
- **Represent thresholds and dates in executable form.** Number and date fields support ordered comparisons. Boolean, enum, and text fields use equality or inequality. The prompt includes arithmetic expressions and variable interpolation for policies tied to a configurable value.

The first three are largely instructions to the model. The field count, existence of referenced fields, and many condition constraints are also enforced by the operation applier. That difference matters when assessing how much confidence to place in each behavior. [Field-generation rules](../lib/landlord-field.ts#L15) · [Question-generation rules](../lib/question.ts#L9) · [Condition grammar](../lib/landlord-rule.ts#L7) · [Question validation](../lib/proposal-ops.ts#L280)

### The model emits ordered edits

The generator is forced to call `propose_operations`. Its vocabulary includes operations such as `add_field`, `update_enum_field`, `add_question`, `update_question`, `add_branch`, `update_branch`, and explicit deletions. A child question can identify its parent question and branch. A top-level question can specify an insertion point. The model is instructed to emit only the changes needed and include a short note for the landlord. [Operation vocabulary](../lib/proposal-ops.ts#L718) · [Generator request](../app/api/generate-property/route.ts#L338)

Order establishes dependencies. In the pets example, `has_pets` must exist before a question can refer to it. The parent question must exist before the branch can be attached. The branch must exist before a child question can be placed under it. This gives the repair process a precise way to report what went wrong. It also makes a one-question edit relatively small even when the existing interview is large. [Ordered application](../lib/proposal-ops.ts#L213)

One implementation detail is easy to miss. **The tool call is forced, but the operation tool does not enable provider-side strict schema mode.** The tool-definition comment explains that the operation vocabulary exceeds a schema-compiler limit. The application relies on parsing, its own semantic checks, and repair. The distinction matters because “the model used the required tool” is a weaker claim than “every operation was valid.” [Actual tool definition](../lib/proposal-ops.ts#L704) · [Parsing and forced tool choice](../app/api/generate-property/route.ts#L207)

## 5. How accuracy is checked and repaired

### First, application code validates the proposed structure

`applyOps` starts from a deep clone of the working state. It processes operations sequentially and records errors with an operation index, code, and message. It checks such things as duplicate question IDs, empty question text, unknown field IDs, too many linked fields, nonexistent parent branches, invalid insertion anchors, unsupported outcomes, and invalid conditions. After processing the operations, it recursively scans the resulting tree for broken references. That last pass catches a problem that might only arise late in the batch, such as deleting a field after a question referring to it was successfully added. [Operation validation](../lib/proposal-ops.ts#L224) · [Final integrity sweep](../lib/proposal-ops.ts#L453)

The generator gets **one initial attempt plus two repair attempts** per invocation. If an operation refers to an unknown field, the next model call receives the actual tool error, including which operation and ID caused the problem. The loop carries the candidate state forward and asks for corrected or additional operations only. If structural errors remain at the end, the invocation fails. A structurally valid proposal can still carry a behavioral warning. [Repair budget and loop](../app/api/generate-property/route.ts#L179) · [Failure and retry handling](../app/api/generate-property/route.ts#L260)

There is a subtle implementation caveat here. The applier’s comment describes failed operations as skipped, but some update handlers mutate one property before checking another. For example, `update_question` can assign new text before discovering an invalid field list. The overall candidate still carries an error and cannot pass structural validation on that attempt, but the next repair iteration may inherit that partial change. The clone protects the original input. It does not provide atomic rollback for every individual operation. [Question update handler](../lib/proposal-ops.ts#L314) · [Working-state advancement](../app/api/generate-property/route.ts#L280)

### Then a second model proposes behavioral examples

After the first structurally clean application, the full property generator makes a separate Haiku call. It supplies the delegated landlord instruction and a compact rendering of the proposed fields and questions. Haiku is asked for **zero to four** concrete applicant-answer sets and an expected terminal outcome for each, `qualified` or `rejected`. The application sanitizes the assertions against the field schema, then evaluates them with a deterministic test walker. [Acceptance prompt and tool](../lib/testing/acceptance-checks.ts#L28) · [One-time check generation](../app/api/generate-property/route.ts#L309)

For example, suppose the landlord explicitly says that dates **before** a specified date should trigger a rejection. A structurally valid proposal might accidentally use `<=`. An assertion for an applicant arriving exactly on the cutoff could expose the error. If execution ends in rejection when the assertion expects qualification, the generator receives feedback containing the concrete answers, expected outcome, and observed outcome. It can revise the operator and try the **same** check again. Generating the assertions once prevents the expected answers from shifting with each attempted fix. [Evaluation and failure feedback](../lib/testing/acceptance-checks.ts#L176) · [Reusing assertions across repairs](../app/api/generate-property/route.ts#L360)

The limits are consequential:

- A test that reaches another unanswered question is **inconclusive** and skipped. It does not count as a pass.
- The checker can produce no usable assertions. Check-generation failure is swallowed so the landlord can still receive a proposal.
- An unresolved behavioral mismatch becomes a review warning after the repair budget is exhausted. Structural errors are fatal to that generation invocation.
- The checker sees the proposed schema as well as the edit request. It is a second model pass, but it can share the generator’s misunderstanding. Four terminal-outcome examples cannot establish full branch coverage, wording quality, or policy compliance.
- Verification uses a dedicated testing walker. Production uses the live chat walker, with additional state such as completed recapture questions. A passing proposal check establishes the observed behavior of that simulation.

[Sanitization and inconclusive outcomes](../lib/testing/acceptance-checks.ts#L121) · [Failure handling and final checks](../app/api/generate-property/route.ts#L367) · [Testing walker](../lib/testing/treeWalker.ts#L120) · [Live walker](../lib/chat-engine.ts#L85)

## 6. How a landlord can see what happened

The project provides three different views because three different questions arise during review.

| Landlord or developer question | What the implementation exposes |
|---|---|
| **“What did it change?”** | A proposal with question and field changes, deletions, variable or settings changes where applicable, and short notes. The landlord reviews the proposal and chooses **Accept & Apply**. |
| **“How could that change an interview?”** | The client applies the proposal to a copy of the property and computes a behavioral diff. It can identify added or removed rejection paths, added or removed questions, changes in relative order, and an outcome change for a surviving condition. It also surfaces failing acceptance checks. |
| **“How did it arrive at this draft?”** | The agent debug trace records the router classification, model and selection reason, iterations, assistant text, tool names and inputs, result previews, and the delegated generation prompt and summary. |

[Proposal review UI](../app/components/RuleProposalModal.tsx#L285) · [Behavioral diff implementation](../lib/testing/behavioral-diff.ts#L173) · [Agent debug trace](../app/api/property-agent/route.ts#L88)

The behavioral diff is especially valuable because the landlord need not trust the model’s one-line summary. A note might say *“Updated the availability question.”* The independently computed diff can show that a rejection path was added or removed. Its default path-enumeration limit is 24, and it records whether enumeration was truncated. A large tree can therefore receive a partial preview. [Behavioral comparison and truncation](../lib/testing/behavioral-diff.ts#L173)

There is also a distinction between **observability and explanation**. The debug trace can show that the conversational agent passed the wrong threshold to the generator. It records observable calls and outputs. It does not establish why the model internally selected that threshold, and the landlord-facing generation summary is less granular than the inner operation-by-operation repair exchange. The server separately logs repair feedback in development. The UI receives a `generating` phase event only when proposal generation actually starts, so a clarification turn can be distinguished from time spent drafting. [Trace contents](../app/api/property-agent/route.ts#L88) · [Generation phase event](../app/api/property-agent/route.ts#L259) · [Repair logging](../app/api/generate-property/route.ts#L260)

## 7. Where token efficiency comes from

| Mechanism | What it saves | Tradeoff or limit |
|---|---|---|
| **Model routing** | Haiku handles classification, simple turns, and acceptance-test authoring. More capable models handle property edits and audits according to settings. | Routing adds a model call to the landlord-chat path. It primarily changes the cost and capability of the calls that follow. |
| **Self-contained generation prompt** | The inner generator gets a compact assignment instead of the entire landlord conversation. | A detail lost during the handoff can be lost to both generation and verification. |
| **Operation-based output** | A small edit can be emitted as a few operations. The model need not regenerate the complete interview. | The generator still receives existing state as input. The largest direct saving here is on output and repeated edits. |
| **Incremental repair** | The model receives specific errors and can emit only missing or corrected operations. | Prior tool calls remain in the repair conversation, so each retry still consumes input tokens. |
| **Compact tool results** | The outer agent receives a short summary of the proposal. The structured result travels separately to the UI. | The summary omits details that the review panel must expose. |
| **Documentation on demand** | `lookup_docs` loads full docs when needed. Previous documentation tool results are replaced with short stubs on subsequent turns. | A later documentation question may require another lookup. |
| **Explicit cache breakpoints** | The landlord agent marks its system/property-context prefix cacheable. Tenant chat separately marks stable extraction and response instructions cacheable and appends changing turn context. | Editing the property changes the prefix. Actual savings depend on eligible requests and cache hits. |
| **Deterministic work after generation** | Structural validation, rule evaluation, tree traversal, behavioral diffing, and assertion execution run locally. | Model calls still author the edits and assertions and handle conversational language. |
| **Bounded loops and outputs** | The outer agent allows six iterations at up to 2,048 output tokens per call. An inner operations call allows 8,192, the acceptance call 1,024, and the router 10. | These are per-call ceilings. One landlord turn can invoke generation more than once. |

[Routing, limits, and usage tracking](../app/api/property-agent/route.ts#L129) · [Operation-call settings](../app/api/generate-property/route.ts#L224) · [Documentation-history compaction](../lib/property-agent-utils.ts#L179) · [Tenant-chat prompt layout](../app/api/chat/route.ts#L302)

Two details qualify any claim about efficiency. **First, the inner property generator is cache-ready in layout, but its call passes a plain system string.** The builder puts stable instructions first and volatile state last, while the model wrapper forwards what it receives. Explicit cache control is visible on the outer agent and tenant-chat paths. **Second, the outer agent builds the property context even on lightweight routes.** Choosing Haiku can make a turn cheaper without making its property context smaller. [Generator prompt layout](../app/api/generate-property/route.ts#L88) · [Model request wrapper](../lib/anthropic.ts#L75) · [Outer property-context construction](../lib/property-agent-utils.ts#L104)

For scale, a straightforward successful edit through landlord chat can involve **five model calls**: router, conversational agent selecting the proposal tool, operations generator, acceptance-check author, and conversational agent summarizing the result. Clarification can end a turn before generation. Repairs or additional tool calls increase the count. The architectural bet is that specialization, smaller handoffs, and local checks justify those calls. The code records input, output, cache-write, and cache-read tokens, but there is a measurement caveat: the generator usage callback also receives the acceptance call’s usage, and the outer route labels it with the configured generation model. That can misattribute Haiku usage in per-model cost analysis. [Outer agent loop and attribution](../app/api/property-agent/route.ts#L199) · [Generation usage callback](../app/api/property-agent/route.ts#L275) · [Acceptance-call usage reporting](../app/api/generate-property/route.ts#L314)

## 8. What happens when the tenant actually answers

Authoring a correct tree solves only half the problem. During an interview, the system still needs to turn a message such as *“Yes, two cats”* into values the tree understands.

1. **Extract candidate facts.** On an ordinary extraction turn, Haiku is forced to call `extract_fields`. The tool asks for known field IDs and extracted values, along with whether the message is relevant.
2. **Normalize and validate the values.** Application code checks candidate extractions against the configured fields and types before merging accepted values into the answer state.
3. **Evaluate the tree.** Code walks the configured questions and branches against the merged answers and property variables. It tracks recapture completion so an intentional revision can advance once answered.
4. **Phrase the response.** The response model receives the selected next action and conversational context. It can phrase the selected question naturally. The authoritative branch selection has already happened in code.

This separation narrows the role of probabilistic interpretation at a consequential point. The extractor can still misread what a tenant said, and a type-correct value can still be factually wrong. But once the same accepted values and interview state are supplied, the branch comparison and next-question selection are reproducible. [Extraction tool](../app/api/chat/route.ts#L87) · [Validation and state merge](../app/api/chat/route.ts#L346) · [Tree decision](../app/api/chat/route.ts#L389) · [Response call](../app/api/chat/route.ts#L468)

## 9. The most important implementation gap I found

**Editing an existing nested question through landlord chat can lose information before the generator starts.** The outer conversational agent sees a recursive summary of the property. When it invokes the generator, however, the route maps existing questions to top-level IDs, text, field IDs, and a shallow list of branch conditions, outcomes, and messages. The handoff omits existing branch IDs, nested subquestions, and the question’s `recapture` flag. `stateFromInput` then assigns fresh branch IDs and initializes each branch’s `subQuestions` to an empty array. [Full tree visible to outer agent](../lib/property-agent-utils.ts#L69) · [Shallow generation handoff](../app/api/property-agent/route.ts#L264) · [State reconstruction](../lib/proposal-ops.ts#L70)

Consider an existing pets question with an approved follow-up that collects type and count. The landlord asks only to reword the parent. The generator can receive the information that the parent has a follow-up branch while receiving none of its children. If the proposal returns the updated parent with that reconstructed branch array, the application’s merge treats an explicitly supplied branch array as a replacement. **A wording edit can therefore remove previously configured follow-ups.** The server-side acceptance checks also start from that reduced baseline. The client-side preview, computed against the actual property, is better positioned to show that questions would disappear. This is a code-traced failure mode. I did not reproduce it through a live landlord session. [Branch replacement semantics](../lib/apply-proposal.ts#L64) · [Server verification baseline](../app/api/generate-property/route.ts#L345) · [Client-side preview baseline](../app/components/RuleProposalModal.tsx#L285)

There is also a second generation endpoint worth distinguishing. `/api/generate-fields` shares the operations and repair loop, accepts a caller-provided field-per-question limit, uses the configured `MODEL` constant, and returns a narrower result containing new fields, questions, and deleted-question IDs. It does **not** install the full property generator’s acceptance-check hook. Claims about behavioral verification therefore depend on which entry point is exercised. [Fields-only endpoint](../app/api/generate-fields/route.ts#L123) · [Full property path](../app/api/generate-property/route.ts#L360)

## 10. What the repository actually verifies

| Evidence | What it establishes |
|---|---|
| **Proposal-operation suite — 20 passed, 0 failed** | Exercises the operation applier and diff logic with concrete inputs. These checks run without a model or network call. [Operation tests](../scripts/test-proposal-ops.ts#L1) |
| **Behavioral-review suite — 15 passed, 0 failed** | Exercises cases including rejection-path changes, removed questions, truncated enumeration, assertion sanitization, and the distinction between preserving and replacing branch arrays. [Behavioral tests](../scripts/test-behavioral-diff.ts#L1) |
| **Generation fixtures and evaluation harness — inspected** | The repository includes cases for pets, conditional income follow-ups, modifying an existing question, availability windows, boolean conditions, and multi-occupant schemas. Its runner supports mock and real outputs, and a model evaluator judges requirements. I did not run the live evaluation or establish a generation pass rate. [Generation fixtures](../lib/testing/aiQuestionTestCases.ts#L34) · [Test runner](../lib/testing/runner.ts#L13) · [Evaluator](../lib/testing/evaluator.ts#L39) |

My assessment is that the project’s strongest design choice is **giving the model a small, inspectable editing language and giving application code responsibility for executing it**. That one choice enables targeted repairs, previews of changed behavior, deterministic live routing, and concise edits. Confidence is highest for a concrete claim such as *“this question references a real numeric field and this condition rejects the supplied example.”* Confidence is lower for *“the generated interview captures everything the landlord meant and preserves every existing behavior.”* The handoff of nested state, the limited scope of acceptance assertions, and the absence of a measured live-generation result are the main reasons for that distinction.
