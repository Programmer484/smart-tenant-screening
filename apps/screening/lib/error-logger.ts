import { createClient } from "@/lib/supabase/server";

export async function logSystemError(args: {
  userId: string;
  propertyId?: string | null;
  source: string;
  errorMessage: string;
}): Promise<void> {
  try {
    const supabase = await createClient();
    const { error } = await supabase.from("system_errors").insert({
      user_id: args.userId,
      property_id: args.propertyId || null,
      source: args.source,
      error_message: args.errorMessage,
    });
    if (error) {
      console.error("[logSystemError] Failed to insert error log:", error.message);
    }
  } catch (err) {
    console.error("[logSystemError] Uncaught exception while logging error:", err);
  }
}
