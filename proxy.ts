import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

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

  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;
  const isPublic = PUBLIC_PREFIXES.some((p) => pathname.startsWith(p));

  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    return NextResponse.redirect(url);
  }

  // Signing in is shared with the tenant portal; using screening needs explicit access.
  if (user && !isPublic) {
    const { data: access } = await supabase
      .from("screening_access").select("user_id").eq("user_id", user.id).maybeSingle();
    if (!access) {
      if (pathname.startsWith("/api/")) {
        return NextResponse.json({ error: "no screening access" }, { status: 403 });
      }
      const url = request.nextUrl.clone();
      url.pathname = "/login";
      url.search = "?error=no_access";
      return NextResponse.redirect(url);
    }
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)",
  ],
};
