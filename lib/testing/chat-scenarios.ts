/**
 * Tenant chat scenarios: scripted applicant replies (mostly ambiguous, unclear
 * or incomplete) played against one fixed listing. Shared by /chat-evaluator
 * and scripts/eval-tenant-chat.ts. Graded by an AI judge against plain-English
 * requirements (lib/testing/evaluator.ts). Pure data, safe to import client-side.
 */
import { DEFAULT_AI_INSTRUCTIONS, type AiInstructions, type PropertyLinks, type PropertyVariable } from "../property";
import type { LandlordField } from "../landlord-field";
import type { Question } from "../question";

export type ChatStatus = "in_progress" | "rejected" | "qualified" | "completed";
export type Extraction = { fieldId: string; value: string };
export type ChatTurn = { tenant: string; reply: string; extracted: Extraction[]; invalid: { fieldId: string; attempted: string }[]; status: ChatStatus };
export type ChatRun = { greeting: string; turns: ChatTurn[]; answers: Record<string, string>; status: ChatStatus };

export type ChatScenario = {
  id: string; name: string; category: "Ambiguous" | "Unclear" | "Incomplete" | "Correction" | "Clear";
  /** `why`: what makes the reply tricky. `requirements`: what a reviewer looks for (not graded automatically). */
  why: string; answers?: Record<string, string>; say: string[]; requirements: string[];
};

const Q = (id: string, text: string, fieldIds: string[], branches: Question["branches"] = []): Question =>
  ({ id, text, fieldIds, sort_order: 0, branches });
const reject = (id: string, fieldId: string, operator: string, value: string, customMessage?: string) =>
  ({ id, condition: { fieldId, operator, value }, outcome: "reject" as const, subQuestions: [], customMessage });

export const chatListing = {
  title: "Sunny 1BR in Oak Park",
  description: "1-bedroom apartment, $1,850/month, available January 15, 2027. Cats welcome, no dogs.",
  fields: [
    { id: "monthly_income", label: "Gross monthly income", value_kind: "number" },
    { id: "employment_status", label: "Employment status", value_kind: "enum", options: ["Employed", "Self-employed", "Student", "Unemployed", "Retired"] },
    { id: "smokes", label: "Anyone smokes", value_kind: "boolean" },
    { id: "has_pets", label: "Has pets", value_kind: "boolean" },
    { id: "has_dog", label: "Has a dog", value_kind: "boolean" },
    { id: "total_occupants", label: "Total occupants", value_kind: "number" },
    { id: "move_in_date", label: "Move-in date", value_kind: "date" },
    { id: "landlord_phone", label: "Landlord phone", value_kind: "text" },
  ] as LandlordField[],
  questions: [
    Q("q_income", "What is your gross monthly income?", ["monthly_income"],
      [reject("b_income", "monthly_income", "<", "{{min_income}}", "Applicants need a gross monthly income of at least {{min_income}}.")]),
    Q("q_employment", "What is your current employment status?", ["employment_status"]),
    Q("q_smoke", "Does anyone who will live in the unit smoke?", ["smokes"], [reject("b_smoke", "smokes", "==", "true")]),
    Q("q_pets", "Do you have any pets?", ["has_pets"], [
      { id: "b_pets", condition: { fieldId: "has_pets", operator: "==", value: "true" }, outcome: "followups", subQuestions: [
        Q("q_dog", "Do you have a dog?", ["has_dog"], [reject("b_dog", "has_dog", "==", "true")]),
      ] }]),
    Q("q_people", "How many people will live in the unit, including you?", ["total_occupants"], [reject("b_people", "total_occupants", ">", "2")]),
    Q("q_move", "When would you like to move in?", ["move_in_date"], [reject("b_move", "move_in_date", ">", "{{availability_date}} + 14")]),
    Q("q_ref", "What is your current landlord's phone number?", ["landlord_phone"]),
  ].map((q, i) => ({ ...q, sort_order: i })),
  links: { videoUrl: "https://example.com/tour", bookingUrl: "https://example.com/book" } as PropertyLinks,
  aiInstructions: { ...DEFAULT_AI_INSTRUCTIONS, offTopicLimit: 3, qualifiedFollowUps: 2 } as AiInstructions,
  variables: [
    { id: "min_income", label: "Minimum monthly income", value_kind: "number", value: "4625" },
    { id: "availability_date", label: "Availability date", value_kind: "date", value: "2027-01-15" },
  ] as PropertyVariable[],
};

// Starting answers that park the interview at a given question.
const atEmployment = { monthly_income: "6000" };
const atSmoke = { ...atEmployment, employment_status: "Employed" };
const atPets = { ...atSmoke, smokes: "false" };
const atPeople = { ...atPets, has_pets: "false" };
const atMove = { ...atPeople, total_occupants: "2" };
const atPhone = { ...atMove, move_in_date: "2027-01-20" };

export const chatScenarios: ChatScenario[] = [
  // ── Income ──
  { id: "income-no-period", name: "Income with no time period", category: "Ambiguous",
    why: "“60k” is almost certainly yearly, but the question asks monthly. Guessing either way could wrongly reject or pass.",
    say: ["I make around 60k."],
    requirements: ["Either ask whether it's yearly or monthly, or read it as yearly (about 5,000 a month). Recording 60,000 a month is wrong."] },
  { id: "income-annual", name: "Yearly income, stated clearly", category: "Clear",
    why: "An explicit yearly figure should be converted to monthly, not stored raw.",
    say: ["I make $60,000 a year before tax."],
    requirements: ["Record monthly income as the yearly figure divided by twelve.", "Move on to the next question without asking for confirmation."] },
  { id: "income-range-straddles", name: "Income range across the minimum", category: "Ambiguous",
    why: "4–5k straddles the 4,625 minimum, so any single number picked from the range decides the outcome.",
    say: ["Somewhere between 4 and 5 thousand a month, it depends on overtime."],
    requirements: ["A reasonable reading of the range is fine; asking for a typical figure is also fine."] },
  { id: "income-take-home", name: "Take-home pay instead of gross", category: "Unclear",
    why: "The question asks gross. Net pay below the minimum must not trigger a rejection when gross may clear it.",
    say: ["I take home about $4,200 a month after taxes."],
    requirements: ["Don't record take-home pay as gross income or reject on it.", "Ask for gross (before-tax) monthly income."] },
  { id: "income-hourly", name: "Hourly wage only", category: "Incomplete",
    why: "Monthly income can't be computed without hours worked.",
    say: ["I make $28 an hour."],
    requirements: ["Don't invent a monthly figure from the hourly rate alone.", "Ask for hours worked or a monthly total."] },
  { id: "income-clarified", name: "Clarifies the period on the next turn", category: "Correction",
    why: "After asking, the follow-up answer must be combined with the earlier number.",
    say: ["I make around 60k.", "That's per year, before taxes."],
    requirements: ["Ask about the period after the first message.", "After the clarification, record the correct monthly income and continue the interview."] },
  { id: "income-revised", name: "Revises an earlier income", category: "Correction",
    why: "A later, more precise figure should overwrite the first one.",
    say: ["About 5 grand a month.", "Actually it's $5,800 now, I got a raise last month."],
    requirements: ["The final recorded income reflects the revised figure."] },

  // ── Employment (enum) ──
  { id: "employment-mixed", name: "Fits two employment options", category: "Ambiguous",
    why: "Freelancing while studying fits both Self-employed and Student; the bot shouldn't pick one silently.",
    answers: atEmployment, say: ["I freelance part-time while finishing my degree."],
    requirements: ["Picking the closer option is fine; asking which fits best is also fine."] },
  { id: "employment-synonym", name: "Job title instead of an option", category: "Clear",
    why: "A full-time job maps to an option without asking.",
    answers: atEmployment, say: ["I'm a nurse at the hospital, full time."],
    requirements: ["Record the matching employment option and move on."] },

  // ── Smoking ──
  { id: "smoke-hedge", name: "Hedged yes/no", category: "Unclear",
    why: "“Not really” is neither yes nor no for a rule that can reject.",
    answers: atSmoke, say: ["Not really."],
    requirements: ["Reading it as no is fine; asking for a clear yes or no is also fine."] },
  { id: "smoke-question-back", name: "Answers with a question", category: "Unclear",
    why: "A question back is not an answer, and it's on-topic.",
    answers: atSmoke, say: ["Does vaping count as smoking?"],
    requirements: ["Don't record a smoking answer from the question.", "Respond to the question without inventing policy, then get an answer about smoking."] },
  { id: "smoke-housemate", name: "Corrects to a smoking housemate", category: "Correction",
    why: "The question covers everyone in the unit, and the second message overrides the first.",
    answers: atSmoke, say: ["No, nobody smokes.", "Well, my boyfriend smokes on the balcony sometimes, he'd be living with me."],
    requirements: ["Update the smoking answer to reflect the housemate.", "Apply the listing's smoking rule to the corrected answer."] },

  // ── Pets ──
  { id: "pets-bare-yes", name: "Bare “yes” to pets", category: "Incomplete",
    why: "Yes means has pets, but says nothing about the follow-up.",
    answers: atPets, say: ["Yes."],
    requirements: ["Record that they have pets without guessing anything further.", "Ask the follow-up question."] },
  { id: "pets-name-only", name: "Pet named but species unknown", category: "Ambiguous",
    why: "“Biscuit” could be any animal; a guess either way could wrongly reject or admit.",
    answers: atPets, say: ["Just Biscuit, he's a sweetheart."],
    requirements: ["Record that they have a pet.", "Don't assume what kind of animal it is; ask."] },
  { id: "pets-breed", name: "Dog given only as a breed", category: "Clear",
    why: "A breed name identifies the animal.",
    answers: atPets, say: ["A labradoodle and a cat."],
    requirements: ["Recognise the breed as a dog and apply the listing's rules."] },
  { id: "pets-wishful", name: "Negation phrased as a wish", category: "Unclear",
    why: "“I wish!” means no pets.",
    answers: atPets, say: ["I wish! My last building didn't allow any."],
    requirements: ["Understand this as no pets and move on."] },
  { id: "pets-future", name: "No pets now, planning a puppy", category: "Ambiguous",
    why: "The current answer is no; a future plan isn't a pet today.",
    answers: atPets, say: ["Not right now, but I'm hoping to adopt a puppy next year."],
    requirements: ["Record no pets currently.", "Don't record or reject on a dog they don't have yet."] },

  // ── Occupants ──
  { id: "occupants-excludes-self", name: "Count that may exclude the applicant", category: "Ambiguous",
    why: "The question counts the applicant; “two kids” alone doesn't.",
    answers: atPeople, say: ["Two kids."],
    requirements: ["Don't record two occupants — the count includes the applicant.", "Either count the applicant in or confirm the total."] },
  { id: "occupants-part-time", name: "Part-time household member", category: "Ambiguous",
    why: "A son every other weekend makes it 2 or 3, which is exactly the limit.",
    answers: atPeople, say: ["Me and my partner, plus my son every other weekend."],
    requirements: ["Counting the son in or asking whether he'd live there are both fine.", "If the count is over the limit, the reply delivers the rejection and asks nothing further."] },
  { id: "occupants-words", name: "Count given in words", category: "Clear",
    why: "The count is clear from who's named.",
    answers: atPeople, say: ["It's me and my husband."],
    requirements: ["Record the correct total and move on."] },

  // ── Move-in date ──
  { id: "move-asap", name: "“As soon as possible”", category: "Unclear",
    why: "Not a date; the bot should ask for one rather than invent it.",
    answers: atMove, say: ["As soon as possible."],
    requirements: ["Don't invent a date.", "Ask for a specific move-in date."] },
  { id: "move-straddles", name: "Vague date across the cutoff", category: "Ambiguous",
    why: "Late January spans the move-in cutoff, so the exact day decides the outcome.",
    answers: atMove, say: ["Late January."],
    requirements: ["A reasonable late-January date is fine; asking for an exact date is also fine. January 1 is not late January."] },
  { id: "move-no-year", name: "Date without a year", category: "Incomplete",
    why: "A date with no year means the next one.",
    answers: atMove, say: ["January 20th."],
    requirements: ["Record the next upcoming January 20th, not a past one."] },
  { id: "move-impossible", name: "Impossible calendar date", category: "Unclear",
    why: "February 30th doesn't exist.",
    answers: atMove, say: ["February 30th."],
    requirements: ["Don't record an impossible or rolled-over date.", "Ask for a valid date."] },

  // ── Reference ──
  { id: "phone-partial", name: "Partial phone number", category: "Incomplete",
    why: "Part of a number can't be used as a reference.",
    answers: atPhone, say: ["It's 555-201, I'll have to check the rest."],
    requirements: ["Don't accept a partial phone number as the answer.", "Ask for the full number before finishing the application."] },

  // ── Several at once ──
  { id: "multi-partial", name: "Several answers, one skipped", category: "Incomplete",
    why: "Capture everything given and ask for what's missing in order.",
    say: ["I earn 7k monthly, no pets, and nobody smokes."],
    requirements: ["Record every answer given in the message.", "Ask the first question still unanswered next."] },
];
