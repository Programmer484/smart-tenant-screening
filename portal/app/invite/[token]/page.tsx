import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";

const inputClass =
  "w-full rounded-lg border border-black/10 bg-white px-4 py-2.5 text-sm text-[#1a2e2a] placeholder:text-[#1a2e2a]/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20";

export default async function InvitePage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ error?: string }>;
}) {
  const { token } = await params;
  const { error } = await searchParams;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=/invite/${token}`);

  async function accept(formData: FormData) {
    "use server";
    const supabase = await createClient();
    const { data, error } = await supabase.schema("portal").rpc("accept_invitation", {
      p_token: token,
      p_full_name: String(formData.get("name") ?? ""),
    });
    revalidatePath("/", "layout");
    if (error) redirect(`/invite/${token}?error=${encodeURIComponent(error.message)}`);
    redirect(data?.[0]?.role === "manager" ? "/inbox" : "/");
  }

  return (
    <main className="mx-auto max-w-2xl space-y-6 p-4 text-[#1a2e2a]">
      <section className="rounded-xl border border-black/10 bg-white p-5">
        <h1 className="text-xl font-semibold">Accept invitation</h1>

        {error && (
          <p role="alert" className="mt-4 rounded-lg bg-red-50 p-3 text-sm text-red-700">
            {error}
          </p>
        )}

        <form action={accept} className="mt-4 space-y-4">
          <label className="block text-sm font-medium">
            Your name
            <input name="name" className={`${inputClass} mt-1`} />
          </label>
          <button
            type="submit"
            className="rounded-lg bg-teal-800 px-4 py-2.5 text-sm font-medium text-white transition-opacity hover:opacity-90"
          >
            Accept invitation
          </button>
        </form>

        <div className="mt-6 flex flex-wrap items-center gap-2 text-xs text-[#1a2e2a]/60">
          <span>You&apos;re signed in as {user.email}. Wrong account?</span>
          <form action="/auth/signout" method="post">
            <button type="submit" className="font-medium text-teal-700 hover:underline">
              Sign out
            </button>
          </form>
        </div>
      </section>
    </main>
  );
}
