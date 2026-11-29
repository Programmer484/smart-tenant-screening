"use client";
// Client-side pieces of the UI kit (see ui.tsx).
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { useFormStatus } from "react-dom";
import { button, cx, inputClass } from "./ui";

/** Submit button for server-action forms: disables while pending so a form can't be submitted twice. */
export function SubmitButton({ children, pending: pendingLabel, variant = "primary", disabled, confirm }: {
  children: React.ReactNode; pending?: string; variant?: keyof typeof button; disabled?: boolean;
  /** Ask before submitting (row-level destructive actions). */
  confirm?: string;
}) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending || disabled} className={button[variant]}
      onClick={(e) => { if (confirm && !window.confirm(confirm)) e.preventDefault(); }}>
      {pending ? (pendingLabel ?? "Saving…") : children}
    </button>
  );
}

export function NavLink({ href, children }: { href: string; children: React.ReactNode }) {
  const path = usePathname();
  const active = path === href || path.startsWith(`${href}/`);
  return (
    <Link href={href} aria-current={active ? "page" : undefined}
      className={cx("rounded-md px-3 py-1.5 text-sm font-medium", active ? "bg-teal-50 text-teal-900" : "text-ink/70 hover:bg-black/5 hover:text-ink")}>
      {children}
    </Link>
  );
}

/** Destructive confirm: the button only enables once the user types the exact name. */
export function ConfirmByTyping({ name, action, label }: { name: string; action: (fd: FormData) => void; label: string }) {
  const [typed, setTyped] = useState("");
  return (
    <form action={action} className="space-y-3">
      <label className="block space-y-1">
        <span className="block text-sm">Type <b>{name}</b> to confirm</span>
        <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" className={inputClass} />
      </label>
      <SubmitButton variant="danger" pending="Deleting…" disabled={typed !== name}>{label}</SubmitButton>
    </form>
  );
}
