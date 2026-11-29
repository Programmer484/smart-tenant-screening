import type { SupabaseClient } from "@supabase/supabase-js";

export type Product = "screening" | "portal";

/** Where each product lives; unset (e.g. locally without the other app) hides links to it. */
export const PRODUCT_URL: Record<Product, string | undefined> = {
  screening: process.env.NEXT_PUBLIC_SCREENING_URL,
  portal: process.env.NEXT_PUBLIC_PORTAL_URL,
};

/**
 * One sign-in for every product: in production both apps set the session cookie on the
 * parent domain (e.g. ".smart-tenant-chat.online"). Unset locally, where ports already share cookies.
 */
export const cookieOptions = process.env.NEXT_PUBLIC_AUTH_COOKIE_DOMAIN
  ? { domain: process.env.NEXT_PUBLIC_AUTH_COOKIE_DOMAIN }
  : undefined;

/** Signing in is shared; using a product needs a row in public.product_access. */
export async function hasProduct(supabase: SupabaseClient, product: Product): Promise<boolean> {
  const { data } = await supabase.rpc("has_product", { p_product: product });
  return data === true;
}
