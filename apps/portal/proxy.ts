import { NextResponse, type NextRequest } from "next/server";
import { getProxySession } from "@smart-tenant/supabase/proxy";
import { hasProduct } from "@smart-tenant/supabase/products";

const PUBLIC_PREFIXES = ["/login", "/auth"];

export async function proxy(request: NextRequest) {
  const { supabase, user, response } = await getProxySession(request);
  const { pathname, search } = request.nextUrl;
  if (PUBLIC_PREFIXES.some((p) => pathname.startsWith(p))) return response();

  if (!user) {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    url.searchParams.set("next", pathname + search);
    return NextResponse.redirect(url);
  }

  // Signing in is shared with screening; using the portal needs portal access.
  // Invitations are how people get it, so /invite only needs a signed-in user.
  if (!pathname.startsWith("/invite/") && !(await hasProduct(supabase, "portal"))) {
    if (pathname.startsWith("/api/")) return NextResponse.json({ error: "no portal access" }, { status: 403 });
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.search = "?error=no_access";
    return NextResponse.redirect(url);
  }

  return response();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
