import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = (await createClient()).schema("portal");
  const [issue, msgs, notes] = await Promise.all([
    db.from("issues").select("*").eq("id", id).maybeSingle(),
    db.from("messages").select("*, attachments(path)").eq("issue_id", id).order("seq"),
    db.from("issue_notes").select("id, author_name, body, created_at").eq("issue_id", id).order("id"),
  ]);
  if (!issue.data) return NextResponse.json({ error: "not found" }, { status: 404 });
  const messages = (msgs.data ?? []).map(({ attachments, ...m }) => ({
    ...m,
    attachments: (attachments as { path: string }[]).map((a) => a.path),
  }));
  return NextResponse.json({ issue: issue.data, messages, notes: notes.data ?? [] });
}
