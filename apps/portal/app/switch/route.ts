import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { PRODUCT_URL } from "@smart-tenant/supabase/products";

// Remembers the choice (shared Supabase user metadata) and opens screening.
export async function POST(req: Request) {
  const supabase = await createClient();
  await supabase.auth.updateUser({ data: { last_product: "screening" } });
  return NextResponse.redirect(PRODUCT_URL.screening || new URL("/", req.url), 303);
}
