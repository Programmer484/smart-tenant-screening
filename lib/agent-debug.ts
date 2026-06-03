/**
 * Debug trace for one property-assistant turn, surfaced in the landlord's
 * Debug tab. Captures routing, model selection, the agent's text/tool calls per
 * iteration, what each generation produced, and token usage.
 */
export type AgentDebugTrace = {
  route: string;
  classification: string;
  model: string;
  modelReason: string;
  pendingProposalApplied: boolean;
  iterations: {
    iter: number;
    stopReason: string | null;
    text: string;
    toolCalls: { name: string; input: unknown }[];
    toolResults: { name: string; isError: boolean; preview: string }[];
  }[];
  generations: {
    prompt: string;
    result: { newFields: number; questions: number; deletedQuestions: number; variablesChanged: boolean; notes: string[] };
  }[];
  usages: {
    phase: string;
    model: string;
    input_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
    output_tokens: number;
  }[];
  durationMs: number;
};
