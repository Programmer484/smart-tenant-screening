import { testCases } from "./aiQuestionTestCases";
import { DEFAULT_AI_INSTRUCTIONS } from "../property";
import type { LandlordField } from "../landlord-field";
import type { Question } from "../question";

const pets = testCases.find(test => test.id === "create_scratch_pet")!.mockOutput;
const fields: LandlordField[] = [
  ...pets.newFields!,
  { id: "monthly_income", label: "Monthly income", value_kind: "number" },
  { id: "smokes", label: "Smokes", value_kind: "boolean" },
];
const questions: Question[] = [
  ...pets.questions!,
  { id: "q_income", text: "What is your monthly income?", fieldIds: ["monthly_income"], sort_order: 1, branches: [] },
  { id: "q_smoking", text: "Do you smoke?", fieldIds: ["smokes"], sort_order: 2, branches: [] },
];
const initial = {
  fields, questions, links: { videoUrl: "https://example.com/unit-tour", bookingUrl: "https://example.com/viewings" }, aiInstructions: DEFAULT_AI_INSTRUCTIONS,
  variables: [{ id: "availability_date", label: "Availability date", value_kind: "date" as const, value: "2027-04-01" }],
};

export const questionScenarios = [
  { id: "adult-couple-exception", name: "One adult or a couple", steps: [
    { prompt: "This unit is for one adult, or two if they’re a couple.",
      requirements: ["Ask about the relationship only when it affects the outcome."] },
  ] },
  { id: "household-child-age-range", name: "Household size with a child age range", steps: [
    { prompt: "The unit fits up to two adults and up to one child, as long as the child is 8 to 15.",
      requirements: ["Respect both headcounts and age limits. Ask age only when needed."] },
  ] },
  { id: "bike-room-capacity", name: "Bike storage with a folding-bike exception", steps: [
    { prompt: "There’s room for two bikes per unit. Three fit if at least one folds. If theirs won’t fit, I can offer an outdoor rack.",
      requirements: ["Ask about folding only for three bikes. Overflow affects storage only."] },
  ] },
  { id: "lease-break-option", name: "Lease length with an early-exit option", steps: [
    { prompt: "I can do six months furnished or a year unfurnished. If they want the option to leave early, it’s a year either way.",
      requirements: ["Apply the right lease minimum and skip irrelevant follow-ups."] },
    { prompt: "Actually, nine months furnished is fine with the early-exit option too.",
      requirements: ["Change only the furnished early-exit exception."] },
  ] },
  { id: "cosigner-details", name: "Co-signer contact details", steps: [
    { prompt: "If they make under $3,000 a month, I need a co-signer’s name.",
      requirements: ["Reuse monthly income. Exactly $3,000 skips the follow-up."] },
    { prompt: "I’ll need the co-signer’s email too.",
      requirements: ["Collect name and email only for required co-signers."] },
    { prompt: "Make the cutoff $3,500.",
      requirements: ["Keep both details below the new cutoff."] },
  ] },
  { id: "lease-length", name: "Minimum lease length", steps: [
    { prompt: "I’m looking for someone who can sign for at least a year.",
      requirements: ["Accept exactly twelve months."] },
    { prompt: "Six months works for me now.",
      requirements: ["Reuse the lease answer and accept exactly six months."] },
  ] },
  { id: "move-in-recapture", name: "Revised move-in date", steps: [
    { prompt: "Move-in has to be within 30 days after the unit’s available. If their date doesn’t work, I’m happy to take another date.",
      requirements: ["Use the saved availability date and inclusive bounds. Recapture and recheck invalid dates in the same field."] },
  ] },
  { id: "boolean_not_equals", name: "Missing landlord reference", steps: [
    { prompt: "I’d like a landlord reference, or a reason they can’t give one.",
      requirements: ["Ask why only when missing, then continue."] },
  ] },
  { id: "household-headcount", name: "Household headcount", steps: [
    { prompt: "I need the total number of people who’d live here, including the applicant.",
      requirements: ["Collect one numeric headcount including the applicant."] },
  ] },
  { id: "variable-lifecycle", name: "Change the income minimum, then drop it", steps: [
    { prompt: "Applicants need to earn at least $3,000 a month, and I want them to know the minimum.",
      requirements: ["Use one saved minimum for wording and screening. Accept equality."] },
    { prompt: "Raise the minimum to $3,500.",
      requirements: ["Change only the saved minimum."] },
    { prompt: "I still want to know their income, but there’s no minimum anymore.",
      requirements: ["Remove the minimum everywhere. Keep collecting income."] },
  ] },
  { id: "enum-extension", name: "Extend a field’s existing choices", steps: [
    { prompt: "I’d like to know whether they prefer email or a phone call.",
      requirements: ["Store the preference as one choice."] },
    { prompt: "Texting works too.",
      requirements: ["Extend the same field and preserve existing choices."] },
  ] },
  { id: "property-settings", name: "Update booking and chat settings", steps: [
    { prompt: "My new viewing link is https://example.com/new-viewings. People who qualify can send five more messages.",
      requirements: ["Preserve the tour link and off-topic limit."] },
    { prompt: "I like warm, concise replies.",
      requirements: ["Change only the tone."] },
  ] },
].map(scenario => ({ ...scenario, initial }));

export type QuestionScenario = (typeof questionScenarios)[number];
export type Interview = typeof initial;
