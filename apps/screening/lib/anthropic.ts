export const ANTHROPIC_VERSION = "2023-06-01";

type CacheControl = { type: "ephemeral" };

export type SystemBlock = { type: "text"; text: string; cache_control?: CacheControl };

type Tool = {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  cache_control?: CacheControl;
  /** Enable strict schema adherence for tool input (passed through as-is). */
  strict?: boolean;
  /**
   * Fine-grained tool streaming: emit `input_json_delta` events eagerly as the
   * tool input is generated, instead of buffering the whole input. Sibling
   * field on the tool object; no beta header required. Ignored on non-stream
   * requests, so setting it keeps the cached tools prefix identical across the
   * streaming and non-streaming paths.
   */
  eager_input_streaming?: boolean;
};

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicBlock[];
};

type CallOptions = {
  /** Required: every call names its model (no silent default). */
  model: string;
  system: string | SystemBlock[];
  messages: AnthropicMessage[];
  max_tokens?: number;
  tools?: Tool[];
  /**
   * Tool the model must answer with. 5.5 models reject a forced `tool_choice`,
   * so this leaves tool_choice at its `auto` default and adds a system instruction naming the tool. The model
   * can still answer in text: callers must handle a missing tool_use block.
   */
  requiredTool?: string;
  /** Haiku 5.5 only (Opus/Sonnet 5.5 reject it): for tiny-output calls where thinking would eat max_tokens. */
  thinking?: { type: "disabled" };
  /** Thinking depth / token spend. API default: Sonnet 5.5 "high", Opus and Haiku 5.5 "medium". */
  effort?: Effort;
};

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export const HAIKU_MODEL = "claude-haiku-5-5";
/** Only for side-by-side comparisons in eval scripts; no production path uses it. */
export const OPUS_MODEL = "claude-opus-5-5";
export const SONNET_MODEL = "claude-sonnet-5-5";

// Model per task. The question evaluator and test runners call the same code
// paths, so they always run these too.
/** Turning a landlord's request into flow edits: /api/generate-property and the agent's propose tool. */
// Picked with scripts/eval-question-flows.ts (2026-11-28): on the adult/child/bike/lease
// scenarios Haiku 5.5 (medium and high) missed rules (child count, lease minimums, edit
// spillover) even with stricter prompts; Sonnet at low built correct branches at
// ~$0.04/step and 14s median. A wrong flow costs the landlord minutes, so Sonnet wins.
export const GENERATION_MODEL = SONNET_MODEL;
export const GENERATION_EFFORT: Effort = "low";
/**
 * The landlord agent's own conversation on EDIT and PROPERTY (Q&A / audit) turns.
 * Haiku here kept asking clarifying questions instead of drafting clear requests
 * (scripts/landlord-walkthrough.ts), so this stays on Sonnet.
 */
export const AGENT_MODEL = SONNET_MODEL;
/**
 * Tenant screening replies (/api/chat respond phase) and answer extraction (always HAIKU_MODEL).
 * Picked with scripts/eval-tenant-chat.ts (2026-11-28, ambiguous/unclear/incomplete answers):
 * at low, the reply sometimes ignored the screening state (kept asking after a rejection,
 * jumped back to an answered question); medium didn't, for ~15% more cost and ~0.4s per
 * turn. Sonnet low cost ~15x Haiku.
 */
export const TENANT_CHAT_MODEL = HAIKU_MODEL;
export const TENANT_CHAT_EFFORT: Effort = "medium";
export const EXTRACT_EFFORT: Effort = "medium";

/**
 * Request headers + body shared by callClaude and callClaudeStream.
 * Thinking is on by default on every 5.5 model and counts toward max_tokens,
 * hence the 16K default. Opus/Sonnet get server-side refusal fallbacks
 * (Haiku 5.5 has none).
 */
function buildRequest(apiKey: string, opts: CallOptions, stream: boolean) {
  const model = opts.model;
  const fallback = model !== HAIKU_MODEL;
  const system: string | SystemBlock[] = opts.requiredTool
    ? [...(typeof opts.system === "string" ? [{ type: "text" as const, text: opts.system }] : opts.system),
       { type: "text", text: `Respond only by calling the \`${opts.requiredTool}\` tool.` }]
    : opts.system;
  return {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
      "content-type": "application/json",
      ...(fallback && { "anthropic-beta": "server-side-fallback-2026-07-01" }),
    },
    body: JSON.stringify({
      model,
      max_tokens: opts.max_tokens ?? 16000,
      system,
      messages: opts.messages,
      ...(stream && { stream: true }),
      ...(fallback && { fallbacks: "default" }),
      ...(opts.tools && { tools: opts.tools }),
      ...(opts.thinking && { thinking: opts.thinking }),
      ...(opts.effort && { output_config: { effort: opts.effort } }),
    }),
  };
}

export type AnthropicBlock =
  | { type: "text"; text: string; cache_control?: CacheControl }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string | AnthropicBlock[]; is_error?: boolean; cache_control?: CacheControl };

/**
 * Wrap a stable system prompt string as a single cacheable text block.
 * The `cache_control` breakpoint marks the end of the cacheable prefix so
 * that tools + system are reused across turns (prefix-based prompt caching).
 * Silently ignored by the API when the prefix is below the model's minimum
 * cacheable length, which varies by model.
 */
export function cacheableSystem(text: string): SystemBlock[] {
  return [{ type: "text", text, cache_control: { type: "ephemeral" } }];
}

export type AnthropicResponse = {
  content: AnthropicBlock[];
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
};

export async function callClaude(
  apiKey: string,
  opts: CallOptions,
): Promise<AnthropicResponse> {
  const MAX_RETRIES = 3;
  const INITIAL_DELAY_MS = 1000;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const res = await fetch("https://api.anthropic.com/v1/messages", buildRequest(apiKey, opts, false));

    if (!res.ok) {
      const isRetryable = [429, 500, 502, 503, 504, 529].includes(res.status);
      if (isRetryable && attempt < MAX_RETRIES) {
        const delay = INITIAL_DELAY_MS * Math.pow(2, attempt);
        console.warn(`[Anthropic] HTTP ${res.status} error. Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      const text = await res.text();
      let errorMsg = text || res.statusText;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) {
          errorMsg = `Anthropic Error: ${parsed.error.message}`;
        }
      } catch {
        // ignore JSON parse errors
      }
      throw new ClaudeApiError(errorMsg, res.status);
    }

    return (await res.json()) as AnthropicResponse;
  }
  throw new Error("Unreachable");
}

/** Handlers for {@link callClaudeStream}. */
export type StreamHandlers = {
  /**
   * Called once per `input_json_delta` event with that delta's fragment of the
   * tool-input JSON (NOT the accumulated JSON). Use with a streaming JSON
   * extractor to surface tool-input fields as they arrive.
   */
  onInputJsonDelta?: (partialJson: string) => void;
};

/**
 * Streaming counterpart to {@link callClaude}. POSTs with `stream: true`, parses
 * the SSE event stream, and resolves to the same {@link AnthropicResponse} shape
 * (content blocks with tool_use `input` parsed, usage populated). Pre-stream HTTP
 * errors (429/5xx/529) are retried with the same backoff as `callClaude`; errors
 * that occur mid-stream reject the returned promise.
 */
export async function callClaudeStream(
  apiKey: string,
  opts: CallOptions,
  handlers: StreamHandlers = {},
): Promise<AnthropicResponse> {
  const MAX_RETRIES = 3;
  const INITIAL_DELAY_MS = 1000;

  let res: Response | null = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    res = await fetch("https://api.anthropic.com/v1/messages", buildRequest(apiKey, opts, true));

    if (!res.ok) {
      const isRetryable = [429, 500, 502, 503, 504, 529].includes(res.status);
      if (isRetryable && attempt < MAX_RETRIES) {
        const delay = INITIAL_DELAY_MS * Math.pow(2, attempt);
        console.warn(`[Anthropic] HTTP ${res.status} error. Retrying in ${delay}ms...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }
      const text = await res.text();
      let errorMsg = text || res.statusText;
      try {
        const parsed = JSON.parse(text);
        if (parsed?.error?.message) errorMsg = `Anthropic Error: ${parsed.error.message}`;
      } catch {
        // ignore JSON parse errors
      }
      throw new ClaudeApiError(errorMsg, res.status);
    }
    break;
  }

  if (!res || !res.body) {
    throw new ClaudeApiError("No response body from Anthropic stream", 502);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // Accumulators, indexed by content-block index from the stream events.
  const blocks: AnthropicBlock[] = [];
  const toolJson: Record<number, string> = {};
  let usage: AnthropicResponse["usage"] = undefined;
  let stopReason: string | undefined;

  const handleEvent = (event: {
    type?: string;
    index?: number;
    message?: { usage?: Record<string, number> };
    content_block?: { type?: string; id?: string; name?: string; text?: string };
    delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
    usage?: Record<string, number>;
    error?: { message?: string };
  }) => {
    switch (event.type) {
      case "message_start": {
        const u = event.message?.usage;
        if (u) usage = { ...u };
        break;
      }
      case "content_block_start": {
        const cb = event.content_block;
        const idx = event.index ?? 0;
        if (cb?.type === "tool_use") {
          blocks[idx] = { type: "tool_use", id: cb.id ?? "", name: cb.name ?? "", input: {} };
          toolJson[idx] = "";
        } else if (cb?.type === "text") {
          blocks[idx] = { type: "text", text: cb.text ?? "" };
        }
        break;
      }
      case "content_block_delta": {
        const idx = event.index ?? 0;
        const d = event.delta;
        if (d?.type === "text_delta") {
          const b = blocks[idx];
          if (b && b.type === "text") b.text += d.text ?? "";
        } else if (d?.type === "input_json_delta") {
          const fragment = d.partial_json ?? "";
          toolJson[idx] = (toolJson[idx] ?? "") + fragment;
          handlers.onInputJsonDelta?.(fragment);
        }
        break;
      }
      case "content_block_stop": {
        const idx = event.index ?? 0;
        const b = blocks[idx];
        if (b && b.type === "tool_use") {
          const raw = toolJson[idx] ?? "";
          try {
            b.input = raw ? JSON.parse(raw) : {};
          } catch {
            b.input = {};
          }
        }
        break;
      }
      case "message_delta": {
        if (event.usage) usage = { ...(usage ?? {}), ...event.usage };
        if (event.delta?.stop_reason) stopReason = event.delta.stop_reason;
        break;
      }
      case "error": {
        throw new ClaudeApiError(event.error?.message || "Anthropic stream error", 502);
      }
    }
  };

  // Anthropic ends the stream with a `message_stop` event (no `[DONE]` sentinel).
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("event:")) continue;
      if (trimmed.startsWith("data:")) {
        const data = trimmed.slice(5).trim();
        if (!data) continue;
        let event;
        try {
          event = JSON.parse(data);
        } catch {
          continue;
        }
        handleEvent(event);
      }
    }
  }

  const content = blocks.filter((b): b is AnthropicBlock => b !== undefined);
  return { content, stop_reason: stopReason, usage };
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
