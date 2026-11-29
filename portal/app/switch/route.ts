import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

// Remembers the choice (shared Supabase user metadata) and opens screening.
export async function POST(req: Request) {
  const supabase = await createClient();
  await supabase.auth.updateUser({ data: { last_product: "screening" } });
  return NextResponse.redirect(process.env.NEXT_PUBLIC_SCREENING_URL || new URL("/", req.url), 303);
}
