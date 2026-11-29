"use client";

import { useState } from "react";

type Extraction = { fieldId: string; value: string };

/** One tenant-chat message bubble, shared by the live chat and the chat evaluator. */
export function ChatBubble({ role, text, streaming, dim }: { role: "assistant" | "user"; text: string; streaming?: boolean; dim?: boolean }) {
  return (
    <div className={`flex ${role === "user" ? "justify-end" : "justify-start"} ${dim ? "opacity-40" : ""}`}>
      <div className={`max-w-[80%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed shadow-sm ${role === "assistant" ? "rounded-tl-sm bg-white text-[#1a2e2a]" : "rounded-tr-sm bg-teal-800 text-white"
        }`}>
        {text.split(/(\*\*[^*]+\*\*)/).map((part, i) =>
          part.startsWith("**") && part.endsWith("**")
            ? <strong key={i}>{part.slice(2, -2)}</strong>
            : part
        )}
        {streaming && (
          <span className="ml-0.5 inline-block h-3.5 w-[2px] translate-y-0.5 animate-pulse rounded-full bg-current align-baseline" aria-hidden />
        )}
      </div>
    </div>
  );
}

export function ExtractionLog({ extracted, defaultOpen = false }: { extracted: Extraction[]; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  if (!extracted.length) return null;
  return (
    <div className="mt-1 ml-1">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex items-center gap-1 text-[10px] text-[#1a2e2a]/35 hover:text-[#1a2e2a]/60"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" className={`transition-transform ${open ? "rotate-90" : ""}`}>
          <path d="M3 2l4 3-4 3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {extracted.length} field{extracted.length > 1 ? "s" : ""} extracted
      </button>
      {open && (
        <pre className="mt-1.5 rounded-lg border border-black/8 bg-black/[0.03] px-3 py-2 font-mono text-[10px] leading-relaxed text-[#1a2e2a]/60">
          {JSON.stringify(extracted, null, 2)}
        </pre>
      )}
    </div>
  );
}
