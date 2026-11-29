// The portal's UI kit. Every page builds from these so layout, wording and colours stay consistent.
// Client-only pieces (pending buttons, active nav, confirm-to-delete) live in ui-client.tsx.
import Link from "next/link";

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

const base = "inline-flex items-center justify-center gap-1.5 rounded-lg px-4 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50";
/** One primary action per screen; secondary for the rest; danger only for destructive actions. */
export const button = {
  primary: `${base} bg-teal-800 text-white hover:bg-teal-900`,
  secondary: `${base} border border-black/10 bg-white text-ink hover:bg-canvas`,
  danger: `${base} bg-red-600 text-white hover:bg-red-700`,
  dangerQuiet: `${base} px-2 text-red-700 hover:bg-red-50`,
};
export const linkClass = "font-medium text-teal-800 hover:underline";
export const inputClass =
  "w-full rounded-lg border border-black/10 bg-white px-3 py-2 text-sm text-ink placeholder:text-ink/40 focus:border-teal-700/40 focus:outline-none focus:ring-2 focus:ring-teal-700/20";

/** Same width as the header, so page content lines up with the nav. */
export function Page({ children, narrow }: { children: React.ReactNode; narrow?: boolean }) {
  return <main className={cx("mx-auto w-full space-y-6 px-4 py-6", narrow ? "max-w-xl" : "max-w-4xl")}>{children}</main>;
}

export function PageHeader({ title, description, back, actions }: {
  title: React.ReactNode; description?: React.ReactNode; back?: { href: string; label: string }; actions?: React.ReactNode;
}) {
  return (
    <header className="space-y-1">
      {back && <Link href={back.href} className="text-sm text-ink/60 hover:text-ink">← {back.label}</Link>}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          {description && <p className="mt-1 text-sm text-ink/60">{description}</p>}
        </div>
        {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
      </div>
    </header>
  );
}

export function Card({ title, description, actions, children, tone }: {
  title?: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode; children?: React.ReactNode; tone?: "danger";
}) {
  return (
    <section className={cx("rounded-xl border bg-white p-5", tone === "danger" ? "border-red-200" : "border-black/10")}>
      {(title || actions) && (
        <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
          <div>
            {title && <h2 className={cx("text-base font-semibold", tone === "danger" && "text-red-700")}>{title}</h2>}
            {description && <p className="mt-0.5 text-sm text-ink/60">{description}</p>}
          </div>
          {actions}
        </div>
      )}
      {children}
    </section>
  );
}

/** Label above, optional hint under the label, control below. */
export function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="block text-sm font-medium">{label}</span>
      {hint && <span className="block text-xs text-ink/60">{hint}</span>}
      {children}
    </label>
  );
}

const tones = {
  neutral: "bg-black/5 text-ink/70",
  teal: "bg-teal-50 text-teal-800",
  blue: "bg-sky-50 text-sky-800",
  amber: "bg-amber-100 text-amber-900",
  red: "bg-red-100 text-red-800",
  green: "bg-emerald-50 text-emerald-800",
};
export type Tone = keyof typeof tones;
export function Badge({ tone = "neutral", children }: { tone?: Tone; children: React.ReactNode }) {
  return <span className={cx("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tones[tone])}>{children}</span>;
}

export function EmptyState({ title, body, action }: { title: string; body?: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-black/15 bg-white px-6 py-10 text-center">
      <p className="font-medium">{title}</p>
      {body && <p className="mx-auto mt-1 max-w-md text-sm text-ink/60">{body}</p>}
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </div>
  );
}

export function Notice({ tone = "teal", title, children }: { tone?: "teal" | "amber" | "red"; title?: string; children: React.ReactNode }) {
  const t = { teal: "border-teal-200 bg-teal-50 text-teal-900", amber: "border-amber-200 bg-amber-50 text-amber-900", red: "border-red-200 bg-red-50 text-red-900" }[tone];
  return (
    <div role={tone === "red" ? "alert" : "status"} className={cx("rounded-lg border px-4 py-3 text-sm", t)}>
      {title && <p className="font-semibold">{title}</p>}
      <div className="whitespace-pre-wrap">{children}</div>
    </div>
  );
}

/** Link-based tabs: the URL is the state, so tabs work without JavaScript and survive refresh. */
export function Tabs({ tabs }: { tabs: { href: string; label: string; active: boolean; count?: number }[] }) {
  return (
    <nav className="flex gap-1 overflow-x-auto overflow-y-hidden border-b border-black/10">
      {tabs.map((t) => (
        <Link key={t.href} href={t.href} aria-current={t.active ? "page" : undefined}
          className={cx("whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium",
            t.active ? "border-teal-800 text-ink" : "border-transparent text-ink/60 hover:text-ink")}>
          {t.label}
          {t.count != null && <span className="ml-1.5 rounded-full bg-black/5 px-1.5 text-xs">{t.count}</span>}
        </Link>
      ))}
    </nav>
  );
}

// ── Shared vocabulary: one wording for issue state everywhere ───────────────
type IssueLike = { resolution: string; responder: string; urgency: string | null };

/** Who has the issue right now, worded for staff or for the resident. */
export function issueStatus(issue: IssueLike, opts: { forStaff: boolean; managerName?: string }): { label: string; tone: Tone } {
  if (issue.resolution === "resolved") return { label: "Resolved", tone: "green" };
  if (issue.responder === "waiting_staff") return opts.forStaff ? { label: "Needs staff", tone: "amber" } : { label: "Waiting for staff", tone: "amber" };
  if (issue.responder === "manager") return { label: opts.forStaff ? `${opts.managerName ?? "A manager"} is handling` : "With property staff", tone: "blue" };
  return { label: "Assistant", tone: "teal" };
}

export function StatusBadge(props: { issue: IssueLike; forStaff: boolean; managerName?: string }) {
  const s = issueStatus(props.issue, props);
  return <Badge tone={s.tone}>{s.label}</Badge>;
}

const urgency: Record<string, { label: string; tone: Tone }> = {
  emergency: { label: "Emergency", tone: "red" }, high: { label: "High", tone: "amber" },
  normal: { label: "Normal", tone: "neutral" }, low: { label: "Low", tone: "neutral" },
};
export function UrgencyBadge({ value }: { value: string | null }) {
  const u = value ? urgency[value] : null;
  return u ? <Badge tone={u.tone}>{u.label}</Badge> : null;
}

export function timeAgo(iso: string, now = Date.now()) {
  const m = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} d ago`;
}
