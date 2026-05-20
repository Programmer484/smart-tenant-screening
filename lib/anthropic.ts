export const ANTHROPIC_VERSION = "2023-06-01";
export const MODEL = "claude-opus-4-7";

type CacheControl = { type: "ephemeral" };

type SystemBlock = { type: "text"; text: string; cache_control?: CacheControl };

type Tool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControl;
};

type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
};

type CallOptions = {
  model?: string;
  system: string | SystemBlock[];
  messages: AnthropicMessage[];
  max_tokens?: number;
  tools?: Tool[];
  tool_choice?: { type: string; name?: string };
};

export const HAIKU_MODEL = "claude-haiku-4-5";
export const SONNET_MODEL = "claude-sonnet-4-6";

export type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | AnthropicBlock[]; is_error?: boolean };

type AnthropicResponse = {
  content: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
};

export async function callClaude(
  apiKey: string,
  opts: CallOptions,
): Promise<AnthropicResponse> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: opts.model ?? MODEL,
      max_tokens: opts.max_tokens ?? 1024,
      system: opts.system,
      messages: opts.messages,
      ...(opts.tools && { tools: opts.tools }),
      ...(opts.tool_choice && { tool_choice: opts.tool_choice }),
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new ClaudeApiError(text || res.statusText, res.status);
  }

  return (await res.json()) as AnthropicResponse;
}

export class ClaudeApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ClaudeApiError";
    this.status = status >= 500 ? 502 : status;
  }
}

/** Extract text from Claude response blocks */
export function extractText(response: AnthropicResponse): string {
  return (
    response.content
      ?.filter((b): b is Extract<AnthropicBlock, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("")
      .trim() ?? ""
  );
}

/** Strip markdown code fences that Claude sometimes adds despite instructions */
export function stripCodeFences(raw: string): string {
  return raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
}
