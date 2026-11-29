import { NextResponse, type NextRequest } from "next/server";
import { getProxySession } from "@smart-tenant/supabase/proxy";
import { hasProduct } from "@smart-tenant/supabase/products";

const PUBLIC_PREFIXES = ["/login", "/auth", "/chat", "/api/chat"];

// Public tenant-facing routes that never depend on the authenticated user.
// For these we skip the Supabase getUser() round-trip entirely (auth routes like
// /login and /auth/callback still go through the client because they refresh the
// session cookie).
const SHORT_CIRCUIT_PREFIXES = [
  "/api/chat",
  "/api/property/public",
  "/api/transcribe",
  "/chat/",
];

export async function proxy(request: NextRequest) {
  const { pathname: earlyPath } = request.nextUrl;
  if (earlyPath === "/question-evaluator" || earlyPath === "/chat-evaluator" || SHORT_CIRCUIT_PREFIXES.some((p) => earlyPath.startsWith(p))) {
    return NextResponse.next({ request });
  }

  const { supabase, user, response } = await getProxySession(request);

  const { pathname } = request.nextUrl;
  const isPublic = PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));

  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  // Signing in is shared with the tenant portal; using screening needs explicit access.
  if (user && !isPublic) {
    if (!(await hasProduct(supabase, "screening"))) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json({ error: "no screening access" }, { status: 403 });
      }
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.search = "?error=no_access";
      return NextResponse.redirect(url);
    }
  }

  return response();
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
