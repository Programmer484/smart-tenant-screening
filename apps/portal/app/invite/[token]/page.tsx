import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { button, Card, Field, inputClass, Notice, Page, PageHeader } from "../../ui";
import { SubmitButton } from "../../ui-client";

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

  // The RPC rejects a wrong recipient with a message that mentions the email address.
  const wrongEmail = !!error && /email/i.test(error);

  return (
    <Page narrow>
      <PageHeader title="You're invited" description="Accept to join the Tenant Portal for your property." />

      {error && (
        <Notice tone="red">
          <p>{error}</p>
          {wrongEmail && (
            <>
              <p className="mt-2">This invitation was sent to a different email address. Sign out and sign in with the invited email.</p>
              <form action="/auth/signout" method="post" className="mt-3">
                <button type="submit" className={button.secondary}>Sign out</button>
              </form>
            </>
          )}
        </Notice>
      )}

      <Card>
        <p className="text-sm text-ink/60">
          Signed in as <span className="font-medium text-ink">{user.email}</span>
        </p>
        <form action={accept} className="mt-4 space-y-4">
          <Field label="Your name" hint="Shown to your property team">
            <input name="name" required autoComplete="name" className={inputClass} />
          </Field>
          <SubmitButton pending="Joining…">Accept invitation</SubmitButton>
        </form>
      </Card>
    </Page>
  );
}
