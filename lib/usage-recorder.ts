import { createServiceClient } from "@/lib/supabase/service";
import { computeAnthropicCost, computeWhisperCost, type AnthropicUsage } from "@/lib/pricing";

export type UsageSource =
  | "landlord_chat"
  | "tenant_chat"
  | "generate_property"
  | "transcribe";

type RecordAnthropicArgs = {
  userId: string;
  propertyId?: string | null;
  source: Exclude<UsageSource, "transcribe">;
  model: string;
  usage: AnthropicUsage;
  metadata?: Record<string, unknown>;
};

type RecordWhisperArgs = {
  userId: string;
  propertyId?: string | null;
  audioSeconds: number;
  metadata?: Record<string, unknown>;
};

/**
 * Insert a usage event for an Anthropic call. Fire-and-forget — never throws,
 * never blocks the caller. Errors are logged but do not propagate.
 */
export async function recordAnthropicUsage(args: RecordAnthropicArgs): Promise<void> {
  try {
    const cost = computeAnthropicCost(args.model, args.usage);
    const db = createServiceClient();
    // Surface prompt-cache effectiveness in the metadata blob too (in addition to
    // the dedicated columns) so cache hit/miss is queryable per event.
    const metadata: Record<string, unknown> | null =
      args.usage.cache_read_input_tokens != null || args.usage.cache_creation_input_tokens != null
        ? {
            ...(args.metadata ?? {}),
            ...(args.usage.cache_read_input_tokens != null
              ? { cache_read_input_tokens: args.usage.cache_read_input_tokens }
              : {}),
            ...(args.usage.cache_creation_input_tokens != null
              ? { cache_creation_input_tokens: args.usage.cache_creation_input_tokens }
              : {}),
          }
        : (args.metadata ?? null);
    const { error } = await db.from("usage_events").insert({
      user_id: args.userId,
      property_id: args.propertyId ?? null,
      source: args.source,
      provider: "anthropic",
      model: args.model,
      input_tokens: args.usage.input_tokens ?? 0,
      cache_creation_tokens: args.usage.cache_creation_input_tokens ?? 0,
      cache_read_tokens: args.usage.cache_read_input_tokens ?? 0,
      output_tokens: args.usage.output_tokens ?? 0,
      cost_usd: cost,
      metadata,
    });
    if (error) console.error("[usage] anthropic insert failed:", error.message);
  } catch (err) {
    console.error("[usage] anthropic insert exception:", err);
  }
}

/**
 * Insert a usage event for a Whisper transcription. Fire-and-forget.
 */
export async function recordWhisperUsage(args: RecordWhisperArgs): Promise<void> {
  try {
    const cost = computeWhisperCost(args.audioSeconds);
    const db = createServiceClient();
    const { error } = await db.from("usage_events").insert({
      user_id: args.userId,
      property_id: args.propertyId ?? null,
      source: "transcribe",
      provider: "openai",
      model: "whisper-1",
      input_tokens: 0,
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      audio_seconds: args.audioSeconds,
      cost_usd: cost,
      metadata: args.metadata ?? null,
    });
    if (error) console.error("[usage] whisper insert failed:", error.message);
  } catch (err) {
    console.error("[usage] whisper insert exception:", err);
  }
}

/**
 * Look up the landlord (user_id) who owns a given property.
 * Returns null if the property is missing. Cached at the function level
 * across a single request is unnecessary — this is one round-trip per turn.
 */
export async function resolveLandlordForProperty(propertyId: string): Promise<string | null> {
  try {
    const db = createServiceClient();
    const { data, error } = await db
      .from("properties")
      .select("user_id")
      .eq("id", propertyId)
      .maybeSingle();
    if (error) {
      console.error("[usage] property lookup failed:", error.message);
      return null;
    }
    return data?.user_id ?? null;
  } catch (err) {
    console.error("[usage] property lookup exception:", err);
    return null;
  }
}
