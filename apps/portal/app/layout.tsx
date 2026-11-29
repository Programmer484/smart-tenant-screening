import type { Metadata } from "next";
import Link from "next/link";
import "./globals.css";
import { createClient } from "@/lib/supabase/server";
import { hasProduct, PRODUCT_URL } from "@smart-tenant/supabase/products";
import { NavLink } from "./ui-client";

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
  const quiet = "rounded-md px-3 py-1.5 text-sm text-ink/70 hover:bg-black/5 hover:text-ink";

  return (
    <html lang="en">
      <body className="min-h-screen bg-canvas text-ink antialiased">
        <header className="border-b border-black/10 bg-white">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center gap-1 px-4 py-2">
            <Link href="/" className="mr-3 flex items-center gap-2 text-sm font-semibold">
              <span className="flex h-7 w-7 items-center justify-center rounded-md bg-teal-800 text-xs font-bold text-white">TP</span>
              Tenant Portal
            </Link>
            {staff && <NavLink href="/inbox">Inbox</NavLink>}
            {staff && <NavLink href="/owner">Properties</NavLink>}
            {user && (
              <div className="ml-auto flex items-center gap-1">
                <span className="hidden max-w-48 truncate px-2 text-xs text-ink/50 sm:inline" title={user.email}>{user.email}</span>
                {canUseScreening && (
                  <form action="/switch" method="post">
                    <button className={quiet} title="Switch to Tenant Screening">Screening ↗</button>
                  </form>
                )}
                <form action="/auth/signout" method="post">
                  <button className={quiet}>Sign out</button>
                </form>
              </div>
            )}
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
