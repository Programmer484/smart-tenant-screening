import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import { createClient } from "@/lib/supabase/server";
import { hasProduct, PRODUCT_URL } from "@smart-tenant/supabase/products";

export const metadata: Metadata = {
  title: "Tenant Portal",
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const { count } = user
    ? await supabase.schema("portal").from("property_members")
        .select("*", { count: "exact", head: true }).eq("user_id", user.id).is("revoked_at", null)
    : { count: 0 };
  const staff = (count ?? 0) > 0;
  const canUseScreening = !!user && !!PRODUCT_URL.screening && (await hasProduct(supabase, "screening"));
  if (user && user.user_metadata?.last_product !== "portal") {
    await supabase.auth.updateUser({ data: { last_product: "portal" } });
  }
  const link = "text-sm text-[#1a2e2a]/70 hover:text-[#1a2e2a]";

  return (
    <html lang="en">
      <body className="min-h-screen bg-[#f7f9f8] text-[#1a2e2a] antialiased">
        <header className="flex items-center gap-4 border-b border-black/10 bg-white px-4 py-2.5">
          <Link href="/" className="mr-auto text-sm font-semibold">Tenant Portal</Link>
          {user && staff && <Link href="/inbox" className={link}>Inbox</Link>}
          {user && staff && <Link href="/owner" className={link}>Properties</Link>}
          {user && canUseScreening && (
            <form action="/switch" method="post">
              <button className={link}>Switch to Tenant Screening</button>
            </form>
          )}
          {user && (
            <form action="/auth/signout" method="post">
              <button className={link}>Sign out</button>
            </form>
          )}
        </header>
        {children}
      </body>
    </html>
  );
}
