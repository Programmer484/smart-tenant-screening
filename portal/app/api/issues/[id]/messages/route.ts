import { NextResponse, after } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { runTriage } from "@/lib/triage";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { clientId, body, paths } = await req.json().catch(() => ({}));
  if (typeof clientId !== "string" || (body != null && typeof body !== "string") || (paths != null && !Array.isArray(paths)))
    return NextResponse.json({ error: "bad request" }, { status: 400 });
  const supabase = await createClient();
  const { data, error } = await supabase.schema("portal").rpc("post_message", {
    p_issue: id, p_client_id: clientId, p_body: body ?? "", p_paths: paths ?? [],
  });
  if (error) return NextResponse.json({ error: error.message }, { status: error.code === "42501" ? 403 : 400 });
  const row = data[0];
  // a manager post flips responder to 'manager', so this only fires for resident posts
  if (row.inserted && row.responder === "assistant") after(() => runTriage(id, row.version));
  return NextResponse.json(row);
}
