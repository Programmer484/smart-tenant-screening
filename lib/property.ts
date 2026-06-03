import type { LandlordField, FieldValueKind } from "./landlord-field";
import type { Question } from "./question";

export type PropertyStatus = "draft" | "published";

export type PropertyLinks = {
  videoUrl: string;
  bookingUrl: string;
};

export const DEFAULT_LINKS: PropertyLinks = { videoUrl: "", bookingUrl: "" };

export type AiExample = { user: string; assistant: string };
export type AiModelPreference = "normal" | "high";

export type AiInstructions = {
  style: string;
  examples: AiExample[];
  /** Off-topic messages before auto-rejection (0 = unlimited) */
  offTopicLimit: number;
  /** Follow-up messages allowed after qualification (0 = close immediately) */
  qualifiedFollowUps: number;
  /** Instruction for the AI when an applicant fails a rule */
  rejectionPrompt: string;
  /** Custom opening instruction when the applicant's name is known */
  greetingWithName: string;
  /** Custom opening instruction when the applicant's name is unknown */
  greetingWithoutName: string;
  /** AI effort level for the chat/audit loop. "normal" = Sonnet, "high" = Opus */
  auditModel?: AiModelPreference;
  /** AI effort level for property generation. "normal" = Sonnet, "high" = Opus */
  generationModel?: AiModelPreference;
  /** AI effort level for the tenant screening chat. "normal" = Sonnet, "high" = Opus */
  tenantChatModel?: AiModelPreference;
};

export const DEFAULT_AI_INSTRUCTIONS: AiInstructions = {
  style: "",
  examples: [],
  offTopicLimit: 3,
  qualifiedFollowUps: 3,
  rejectionPrompt: "Let the applicant know they don't meet the requirement, state the reason, and close the conversation.",
  greetingWithName: "",
  greetingWithoutName: "",
  auditModel: "normal",
  generationModel: "normal",
  tenantChatModel: "normal",
};

/** Merge partial/missing settings with defaults */
export function resolveAiInstructions(
  raw: Partial<AiInstructions> | null | undefined,
): AiInstructions {
  return { ...DEFAULT_AI_INSTRUCTIONS, ...raw };
}

export type PropertyVariable = {
  id: string;
  label: string;
  value: string;
  value_kind?: FieldValueKind;
  /** Client-only stable key for React lists; not persisted meaningfully */
  _clientId?: string;
};

export type Persona = {
  id: string;
  name: string;
  scenario: string;
  /** Pre-set answers for the persona (the landlord's baseline). */
  answers: Record<string, string>;
  source: "generated" | "custom" | "jump";
  /** When true the persona is in-memory only and is never written to the database. */
  ephemeral?: boolean;
};

export type PublishedState = {
  title: string;
  description: string;
  fields: LandlordField[];
  questions: Question[];
  links: PropertyLinks;
  ai_instructions: AiInstructions;
  variables: PropertyVariable[];
};

/** Raw shape as stored in the `properties` table */
export type PropertyRecord = {
  id: string;
  user_id: string;
  slug: string;
  status: PropertyStatus;
  title: string;
  description: string;
  /** Canonical data fields (the truth layer) */
  fields: LandlordField[];
  /** Ordered questions for the interview flow, with conditional branches */
  questions: Question[];
  links: PropertyLinks;
  ai_instructions: AiInstructions;
  /** Landlord-defined template variables inserted into question text */
  variables: PropertyVariable[];
  /** Free-form notes the landlord-assistant chatbot reads and can append to. */
  agent_memory: string;
  /** Custom test personas created by the landlord */
  test_personas?: Persona[];
  published_state?: PublishedState | null;
  created_at: string;
  updated_at: string;
};
