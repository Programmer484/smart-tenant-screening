import { createBrowserClient } from "@supabase/ssr";
import { cookieOptions } from "./products";

/** Browser client — anon key, respects RLS, safe in client components. */
export function createClient() {
  // Literal process.env reads so Next inlines them into the browser bundle.
  return createBrowserClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    { cookieOptions },
  );
}
