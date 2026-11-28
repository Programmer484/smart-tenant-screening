import type { LandlordField, FieldValueKind } from "@/lib/landlord-field";
import type { Question } from "@/lib/question";
import type { AiInstructions, PropertyVariable, PropertyLinks } from "@/lib/property";
import { evalBranchCondition } from "@/lib/rule-engine";

export function isValidExtraction(
  value: string,
  kind: FieldValueKind,
  options?: string[],
): boolean {
  switch (kind) {
    case "number":  return !isNaN(Number(value));
    case "boolean": return ["true", "false"].includes(value.toLowerCase());
    case "date":    return !isNaN(Date.parse(value));
    case "enum":    return (options ?? []).some((o) => o.toLowerCase() === value.toLowerCase());
    case "text":    return true;
    default:        return true;
  }
}

/**
 * Best-effort normalization of a raw extracted string toward its field kind,
 * applied BEFORE isValidExtraction. Conservative: only transforms when the
 * result is unambiguous, otherwise returns the input trimmed so validation
 * can still reject genuinely uninterpretable answers ("three grand").
 */
export function normalizeExtraction(
  value: string,
  kind: FieldValueKind,
  options?: string[],
): string {
  const trimmed = value.trim();
  switch (kind) {
    case "number": {
      // Strip trailing rate suffixes ("/mo", "per month", "monthly").
      let s = trimmed.replace(/\s*(?:\/\s*mo(?:nth)?|per\s*mo(?:nth)?|monthly)\s*$/i, "").trim();
      // Strip currency symbols, thousands separators and internal whitespace.
      s = s.replace(/[$€£,\s]/g, "");
      // Trailing k/K means ×1000 ("3k" → 3000, "3.5k" → 3500).
      let mult = 1;
      if (/[kK]$/.test(s)) {
        mult = 1000;
        s = s.slice(0, -1);
      }
      if (s !== "" && Number.isFinite(Number(s))) {
        return String(Number(s) * mult);
      }
      return trimmed; // leave uninterpretable input for isValidExtraction to reject
    }
    case "boolean": {
      const t = trimmed.toLowerCase();
      if (["true", "yes", "yeah", "yep", "y", "sure", "of course"].includes(t)) return "true";
      if (["false", "no", "nope", "n", "never"].includes(t)) return "false";
      return trimmed;
    }
    case "enum": {
      const opts = options ?? [];
      // 1) exact case-insensitive match (existing behavior)
      const exact = opts.find((o) => o.toLowerCase() === trimmed.toLowerCase());
      if (exact) return exact;
      // 2) normalized match ignoring punctuation/whitespace; canonicalize if unique
      const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
      const target = norm(trimmed);
      if (target !== "") {
        const matches = opts.filter((o) => norm(o) === target);
        if (matches.length === 1) return matches[0]!;
      }
      return trimmed;
    }
    case "date":
      return trimmed; // route normalizes parseable dates to ISO separately
    case "text":
    default:
      return trimmed;
  }
}

export type WalkResult = {
  nextQuestion: Question | null;
  branchOutcome: "reject" | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  triggerBranch?: any;
};

export function walkTree(
  qs: Question[],
  fields: LandlordField[],
  answers: Record<string, string>,
  variables: PropertyVariable[] = [],
  completedQIds: Set<string> = new Set(),
): WalkResult {
  const sorted = [...qs].sort((a, b) => a.sort_order - b.sort_order);

  for (const q of sorted) {
    // Recapture questions are treated as unanswered until explicitly completed,
    // even if their fields were filled by an earlier question.
    const allFilled = (q.recapture && !completedQIds.has(q.id))
      ? false
      : q.fieldIds.every((fid) => answers[fid] !== undefined);

    // A question's branches run only once it is answered. Math conditions read
    // missing fields as 0, so evaluating early could reject before asking.
    if (!allFilled) {
      return { nextQuestion: q, branchOutcome: null };
    }

    const matchingBranch = q.branches.find((b) =>
      evalBranchCondition(b.condition, fields, answers, variables),
    );
    const outcome = matchingBranch?.outcome ?? "continue";

    if (outcome === "reject") return { nextQuestion: null, branchOutcome: "reject", triggerBranch: matchingBranch };

    if (outcome === "followups" && matchingBranch?.subQuestions.length) {
      const sub = walkTree(matchingBranch.subQuestions, fields, answers, variables, completedQIds);
      if (sub.nextQuestion || sub.branchOutcome) return sub;
    }
  }

  return { nextQuestion: null, branchOutcome: null };
}

export function interpolateVars(text: string, variables: PropertyVariable[]): string {
  if (!variables.length) return text;
  return text.replace(/\{\{([^}]+)\}\}/g, (_, expr) => {
    const m = expr.trim().match(/^([a-z][a-z0-9_]*)(?:\s*([+\-*])\s*(\d+(?:\.\d+)?))?$/);
    if (!m) return `{{${expr}}}`;
    const [, key, op, offsetStr] = m;
    const v = variables.find((x) => x.id === key);
    if (!v) return `{{${expr}}}`;
    
    if (!op) return v.value;
    
    const offsetNum = parseFloat(offsetStr);
    if (v.value_kind === "date") {
      const ts = Date.parse(v.value);
      if (isNaN(ts)) return v.value;
      if (op === "*") return v.value;
      const d = new Date(ts + (op === "+" ? 1 : -1) * offsetNum * 86_400_000);
      return d.toISOString().slice(0, 10);
    }
    if (v.value_kind === "number") {
      const num = Number(v.value);
      if (isNaN(num)) return v.value;
      if (op === "*") return String(num * offsetNum);
      return String(op === "+" ? num + offsetNum : num - offsetNum);
    }
    
    return v.value;
  });
}

const GROUNDING_INSTRUCTION =
  "Only answer property questions using the property description above. If the information is not there, say you don't have that detail and suggest contacting the landlord, then redirect the applicant back to the screening questions. Never invent details.";

/** The stable extraction directive (byte-identical across every turn). */
const EXTRACTION_RULES =
  "Your only job right now is to extract field values from the applicant's LATEST message into the FIELD SCHEMA. Only use field IDs from the schema. If a value was implied earlier but not yet extracted, extract it now. Only extract a value the applicant actually gave. If their answer isn't enough to determine it (an hourly rate with no hours, a partial phone number or address, a date that doesn't exist), leave that field out so they are asked to clarify; never fill the gap with an assumption. Set message_relevant based on whether the latest user message (not earlier ones) is related to this rental application. Do not write a reply.";

/** FIELD SCHEMA block WITHOUT per-turn answer values (stable across turns). */
function renderFieldSchema(fields: LandlordField[]): string {
  if (fields.length === 0) return "  None defined.";
  return fields
    .map((f) => {
      let line = `  - ${f.id}: ${f.value_kind}`;
      if (f.label) line += ` ("${f.label}")`;
      if (f.options?.length) line += `, options: [${f.options.join(", ")}]`;
      return line;
    })
    .join("\n");
}

/** INTERVIEW QUESTIONS block WITHOUT per-turn ✅/❌ status (stable across turns). */
function renderQuestions(questions: Question[], variables: PropertyVariable[]): string {
  if (questions.length === 0) return "  None defined.";
  return [...questions]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((q, i) => `  ${i + 1}. "${interpolateVars(q.text, variables)}" → fields: [${q.fieldIds.join(", ")}]`)
    .join("\n");
}

/**
 * STABLE system prompt: byte-identical across every turn of a session for a
 * given property config. This is the cacheable prefix — nothing that changes
 * per turn (answers, completion status, next question) belongs here. Per-turn
 * state is delivered via buildTurnContext / buildExtractTurnContext in a
 * trailing block on the last user message instead.
 *
 * variant "respond" builds the full persona + style prompt for the reply call;
 * variant "extract" builds the leaner schema + extraction-rules prompt for the
 * Haiku extraction call. They run on different models and never share a cache.
 */
export function buildStableSystemPrompt(
  title: string,
  description: string,
  fields: LandlordField[],
  questions: Question[],
  ai: AiInstructions,
  variables: PropertyVariable[] = [],
  links?: PropertyLinks,
  variant: "respond" | "extract" = "respond",
): string {
  let prompt = `You are a rental screening assistant for "${title}".

PROPERTY:
${description}

FIELD SCHEMA (data to collect):
${renderFieldSchema(fields)}

INTERVIEW QUESTIONS (ask in this order):
${renderQuestions(questions, variables)}`;

  if (variant === "extract") {
    prompt += `\n\nINSTRUCTIONS:\n${EXTRACTION_RULES}`;
    return prompt;
  }

  const linkLines: string[] = [];
  if (links?.videoUrl) linkLines.push(`  - Video tour: ${links.videoUrl}`);
  if (links?.bookingUrl) linkLines.push(`  - Book a viewing: ${links.bookingUrl}`);
  prompt += `\n\nLINKS (reference only — share ONLY when the per-turn screening state instructs you to):\n${linkLines.length ? linkLines.join("\n") : "  None."}`;

  if (ai.style?.trim()) {
    // Single authoritative style block (formerly duplicated as STYLE + a
    // CRITICAL STYLE ENFORCEMENT bullet). Tone/format/length emphasis folded in.
    prompt += `\n\nSTYLE (follow these instructions EXACTLY — tone, formatting, and especially length constraints must be honored on every single message):\n${ai.style.trim()}`;
  }

  if (ai.examples?.length) {
    const pairs = ai.examples
      .filter((e) => e.user.trim() && e.assistant.trim())
      .map((e) => `Tenant: "${e.user}"\nYou: "${e.assistant}"`)
      .join("\n\n");
    if (pairs) {
      prompt += `\n\nEXAMPLES (match this tone and style):\n${pairs}`;
    }
  }

  prompt += `\n\nINSTRUCTIONS:
- ${GROUNDING_INSTRUCTION}
- Extract screening values from each message into the FIELD SCHEMA. Values: plain strings, numbers like "3500", booleans as "true"/"false".
- NEVER invent new fields or ask about topics not in the FIELD SCHEMA.
- NEVER deviate from the INTERVIEW QUESTIONS order, EXCEPT to follow up on missing fields from a previous question.
- The applicant's LATEST message carries a <screening_state> block with the current progress, the exact next question to ask, and any special instructions for this turn. Follow it precisely.`;

  return prompt;
}

/** Compute the "next action" instruction for a given answer state. */
function nextInstructionFor(
  fields: LandlordField[],
  nextQuestion: Question | null,
  branchOutcome: "reject" | null,
  answers: Record<string, string>,
  variables: PropertyVariable[],
): string {
  // Rejection wins over a pending question (off-topic rejects still have one).
  if (branchOutcome === "reject") {
    return "The application is REJECTED. Do NOT ask any more questions. Deliver the rejection described below concisely: 1–2 short sentences stating the reason, no extra advice or pleasantries.";
  }
  if (nextQuestion) {
    const missingFieldIds = nextQuestion.fieldIds.filter((fid) => answers[fid] === undefined);
    const partiallyAnswered = nextQuestion.fieldIds.some((fid) => answers[fid] !== undefined);

    if (partiallyAnswered && missingFieldIds.length > 0) {
      const missingList = missingFieldIds
        .map((fid) => {
          const f = fields.find((x) => x.id === fid);
          return f ? `"${f.label || f.id}" (${f.id}, type: ${f.value_kind})` : fid;
        })
        .join(", ");
      return `FOLLOW-UP REQUIRED: The applicant's previous answer didn't cover all fields. Ask a follow-up to collect these missing fields: ${missingList}. Be conversational — don't just list the fields, ask naturally.`;
    }
    const fieldDetails = missingFieldIds
      .map((fid) => {
        const f = fields.find((x) => x.id === fid);
        return f ? `${f.id} (${f.value_kind})` : fid;
      })
      .join(", ");
    return `NEXT QUESTION: Ask exactly this: "${interpolateVars(nextQuestion.text, variables)}". This question collects fields: [${fieldDetails}].`;
  }
  return "All screening questions have been collected. Do not ask any more questions. Thank the applicant and let them know their application is complete and will be reviewed.";
}

export type InvalidExtractionNote = { label: string; attempted: string; kind: FieldValueKind };

/**
 * PER-TURN dynamic context for the RESPOND call. Rendered as a <screening_state>
 * block that the route appends to the last user message (NOT the system prompt,
 * so the system prefix stays cacheable). Contains: current field values,
 * per-question completion status, the next-action instruction, any
 * rejection/qualified/off-topic responseContext, and invalid-extraction feedback.
 */
export function buildTurnContext(
  fields: LandlordField[],
  questions: Question[],
  answers: Record<string, string>,
  variables: PropertyVariable[] = [],
  opts: {
    overrideBranchOutcome?: "reject" | null;
    responseContext?: string;
    invalidExtractions?: InvalidExtractionNote[];
    /** Labels of fields the applicant was just asked for but that this turn did not record. */
    unrecorded?: string[];
  } = {},
): string {
  const walked = walkTree(questions, fields, answers, variables);
  const nextQuestion = walked.nextQuestion;
  const branchOutcome =
    opts.overrideBranchOutcome !== undefined ? opts.overrideBranchOutcome : walked.branchOutcome;

  const answeredFields = fields.filter((f) => answers[f.id] !== undefined);

  const fieldStatus = fields.length > 0
    ? fields
        .map((f) => {
          const val = answers[f.id];
          return val !== undefined ? `  - ${f.id} = "${val}" ✅` : `  - ${f.id} = ? ❌`;
        })
        .join("\n")
    : "  None defined.";

  const questionStatus = questions.length > 0
    ? [...questions]
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((q, i) => {
          const allFilled = q.fieldIds.every((fid) => answers[fid] !== undefined);
          return `  ${i + 1}. "${interpolateVars(q.text, variables)}" ${allFilled ? "✅ done" : "❌ pending"}`;
        })
        .join("\n")
    : "  None defined.";

  const nextInstruction = nextInstructionFor(fields, nextQuestion, branchOutcome, answers, variables);

  // On reject, omit progress: a "❌ pending" question pulls the model into asking it.
  const parts = branchOutcome === "reject"
    ? [`NEXT ACTION:\n${nextInstruction}`]
    : [
        `FIELD STATUS (${answeredFields.length}/${fields.length} collected):\n${fieldStatus}`,
        `QUESTION PROGRESS:\n${questionStatus}`,
        `NEXT ACTION:\n${nextInstruction}`,
      ];

  if (opts.unrecorded?.length && branchOutcome !== "reject") {
    parts.push(`NOT RECORDED:\nThe applicant's latest message did not give a usable answer for: ${opts.unrecorded.join(", ")}. Nothing was saved for it, so do not say it was noted or move past it. If they tried to answer, say briefly what is missing or unclear and ask for it again; otherwise ask the question.`);
  }

  if (opts.invalidExtractions?.length) {
    const lines = opts.invalidExtractions
      .map(
        (iv) =>
          `- The applicant's answer for "${iv.label}" ("${iv.attempted}") could not be interpreted as a ${iv.kind}. Ask them to clarify with a specific ${iv.kind} — do not just repeat the original question.`,
      )
      .join("\n");
    parts.push(`CLARIFICATION NEEDED:\n${lines}`);
  }

  const responseContext = opts.responseContext?.trim();
  if (responseContext) {
    parts.push(responseContext);
  }

  return `<screening_state>\n${parts.join("\n\n")}\n</screening_state>`;
}

/**
 * PER-TURN dynamic context for the EXTRACT call. Tells the Haiku extractor which
 * fields are already captured (so it can fill still-missing ones from the latest
 * message) without baking that state into the cacheable system prefix.
 */
export function buildExtractTurnContext(
  fields: LandlordField[],
  answers: Record<string, string>,
  // ponytail: UTC date, so it can be a day off near midnight; use the listing's timezone if that ever matters.
  today = new Date(),
): string {
  const captured = fields.filter((f) => answers[f.id] !== undefined);
  const missing = fields.filter((f) => answers[f.id] === undefined);
  const capturedBlock = captured.length
    ? captured.map((f) => `  - ${f.id} = "${answers[f.id]}"`).join("\n")
    : "  (none yet)";
  const missingBlock = missing.length ? missing.map((f) => f.id).join(", ") : "(none)";
  return `<screening_state>\nAlready captured (do not duplicate unless the latest message changes them):\n${capturedBlock}\n\nStill missing: ${missingBlock}\nExtract values for still-missing fields from the applicant's LATEST message when present.\n\nToday's date: ${today.toISOString().slice(0, 10)}. A date given without a year means its next occurrence after today.\n</screening_state>`;
}
