import Link from "next/link";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";

const inputClass =
  "w-full rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] placeholder:text-[#1a2e2a]/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20";

async function createProperty(formData: FormData) {
  "use server";
  const supabase = await createClient();
  const { data: id, error } = await supabase.schema("portal").rpc("create_property", {
    p_name: String(formData.get("name") ?? ""),
    p_display_name: String(formData.get("display_name") ?? ""),
  });
  revalidatePath("/owner");
  if (error) redirect(`/owner?error=${encodeURIComponent(error.message)}`);
  redirect(`/owner/${id}`);
}

export default async function OwnerHome({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login?next=/owner");

  const { data: rows } = await supabase
    .schema("portal")
    .from("property_members")
    .select("property_id, properties(name)")
    .eq("user_id", user.id)
    .eq("role", "owner")
    .is("revoked_at", null);

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-4 text-[#1a2e2a]">
      <h1 className="text-xl font-semibold">Your properties</h1>

      {error && (
        <p role="alert" className="rounded-lg bg-red-50 p-3 text-sm text-red-700">
          {error}
        </p>
      )}

      <section className="rounded-xl border border-black/10 bg-white p-5">
        {rows?.length ? (
          <ul className="divide-y divide-black/10">
            {rows.map((r) => (
              <li key={r.property_id}>
                <Link
                  href={`/owner/${r.property_id}`}
                  className="block py-3 text-sm font-medium text-teal-800 hover:underline"
                >
                  {(r.properties as unknown as { name: string } | null)?.name ?? "Untitled property"}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-[#1a2e2a]/60">You don&apos;t own any properties yet.</p>
        )}
      </section>

      <section className="rounded-xl border border-black/10 bg-white p-5">
        <h2 className="text-base font-semibold">Set up a property</h2>
        <form action={createProperty} className="mt-4 space-y-4">
          <label className="block text-sm font-medium">
            Property name
            <input name="name" required placeholder="e.g. Maple Court" className={`${inputClass} mt-1`} />
          </label>
          <label className="block text-sm font-medium">
            Your name as shown to residents
            <input name="display_name" className={`${inputClass} mt-1`} />
          </label>
          <button
            type="submit"
            className="rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            Create property
          </button>
        </form>
      </section>
    </main>
  );
}
