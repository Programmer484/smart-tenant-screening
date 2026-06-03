"use client";

import type { AgentDebugTrace } from "@/lib/agent-debug";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-black/8 bg-background px-3 py-2">
      <div className="text-[10px] uppercase tracking-wide text-foreground/40">{label}</div>
      <div className="mt-0.5 font-mono text-xs text-foreground/80 break-words">{value}</div>
    </div>
  );
}

function fmt(n: number): string {
  return n.toLocaleString();
}

export default function AgentDebugPanel({ trace }: { trace: AgentDebugTrace | null }) {
  if (!trace) {
    return (
      <div className="rounded-xl border border-dashed border-foreground/15 p-6 text-sm text-foreground/50">
        No debug trace yet. Open the property assistant (bottom-right) and send a message — the routing,
        model choice, reasoning, tool calls, and token usage for that turn will appear here.
      </div>
    );
  }

  const totals = trace.usages.reduce(
    (acc, u) => {
      acc.input += u.input_tokens;
      acc.cacheRead += u.cache_read_input_tokens;
      acc.cacheWrite += u.cache_creation_input_tokens;
      acc.output += u.output_tokens;
      return acc;
    },
    { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  );

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="text-sm font-medium text-foreground/80">Last assistant turn</h3>
        <p className="text-xs text-foreground/55">Routing, model selection, and the agent&apos;s full reasoning + tool activity for the most recent message.</p>
      </div>

      {/* Routing & model */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Classification" value={trace.classification} />
        <Stat label="Model" value={trace.model} />
        <Stat label="Routed because" value={trace.modelReason} />
        <Stat label="Duration" value={`${(trace.durationMs / 1000).toFixed(1)}s`} />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Router output" value={trace.route || "—"} />
        <Stat label="Draft applied to context" value={trace.pendingProposalApplied ? "yes" : "no"} />
        <Stat label="Iterations" value={String(trace.iterations.length)} />
        <Stat label="Generations" value={String(trace.generations.length)} />
      </div>

      {/* Token usage */}
      <section>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-foreground/55">Token usage</h4>
        <div className="overflow-hidden rounded-lg border border-black/8">
          <table className="w-full text-left text-xs">
            <thead className="bg-foreground/[0.03] text-foreground/50">
              <tr>
                <th className="px-3 py-1.5 font-medium">Phase</th>
                <th className="px-3 py-1.5 font-medium">Model</th>
                <th className="px-3 py-1.5 text-right font-medium">Input</th>
                <th className="px-3 py-1.5 text-right font-medium">Cache R/W</th>
                <th className="px-3 py-1.5 text-right font-medium">Output</th>
              </tr>
            </thead>
            <tbody className="font-mono">
              {trace.usages.map((u, i) => (
                <tr key={i} className="border-t border-black/5">
                  <td className="px-3 py-1.5 text-foreground/70">{u.phase}</td>
                  <td className="px-3 py-1.5 text-foreground/50">{u.model}</td>
                  <td className="px-3 py-1.5 text-right text-foreground/70">{fmt(u.input_tokens)}</td>
                  <td className="px-3 py-1.5 text-right text-foreground/50">{fmt(u.cache_read_input_tokens)}/{fmt(u.cache_creation_input_tokens)}</td>
                  <td className="px-3 py-1.5 text-right text-foreground/70">{fmt(u.output_tokens)}</td>
                </tr>
              ))}
              <tr className="border-t border-black/10 bg-foreground/[0.02] font-semibold">
                <td className="px-3 py-1.5 text-foreground/70" colSpan={2}>Total</td>
                <td className="px-3 py-1.5 text-right text-foreground/70">{fmt(totals.input)}</td>
                <td className="px-3 py-1.5 text-right text-foreground/50">{fmt(totals.cacheRead)}/{fmt(totals.cacheWrite)}</td>
                <td className="px-3 py-1.5 text-right text-foreground/70">{fmt(totals.output)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Generations */}
      {trace.generations.length > 0 && (
        <section>
          <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-foreground/55">Proposal generations</h4>
          <div className="flex flex-col gap-2">
            {trace.generations.map((g, i) => (
              <div key={i} className="rounded-lg border border-black/8 bg-background p-3">
                <div className="text-[10px] uppercase tracking-wide text-foreground/40">Prompt sent to generator</div>
                <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-xs text-foreground/75">{g.prompt}</pre>
                <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-foreground/60">
                  <span className="rounded bg-black/5 px-1.5 py-0.5">{g.result.newFields} new field(s)</span>
                  <span className="rounded bg-black/5 px-1.5 py-0.5">{g.result.questions} question(s)</span>
                  <span className="rounded bg-black/5 px-1.5 py-0.5">{g.result.deletedQuestions} deleted</span>
                  {g.result.variablesChanged && <span className="rounded bg-black/5 px-1.5 py-0.5">variables changed</span>}
                </div>
                {g.result.notes.length > 0 && (
                  <p className="mt-2 text-xs text-foreground/55">Notes: {g.result.notes.join(" ")}</p>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Iterations */}
      <section>
        <h4 className="mb-2 text-xs font-semibold uppercase tracking-wider text-foreground/55">Agent iterations</h4>
        <div className="flex flex-col gap-2">
          {trace.iterations.map((it) => (
            <div key={it.iter} className="rounded-lg border border-black/8 bg-background p-3">
              <div className="mb-1 flex items-center gap-2 text-xs">
                <span className="rounded bg-teal-700/10 px-1.5 py-0.5 font-mono font-semibold text-teal-700">#{it.iter}</span>
                <span className="text-foreground/45">stop: {it.stopReason ?? "—"}</span>
              </div>
              {it.text && (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs text-foreground/75">{it.text}</pre>
              )}
              {it.toolCalls.map((tc, j) => (
                <div key={j} className="mt-2 rounded border border-violet-200 bg-violet-50/40 p-2">
                  <div className="font-mono text-[11px] font-semibold text-violet-700">→ {tc.name}()</div>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/70">{JSON.stringify(tc.input, null, 2)}</pre>
                </div>
              ))}
              {it.toolResults.map((tr, j) => (
                <div key={j} className={`mt-1.5 rounded border p-2 ${tr.isError ? "border-red-200 bg-red-50/40" : "border-black/8 bg-foreground/[0.02]"}`}>
                  <div className={`font-mono text-[11px] font-semibold ${tr.isError ? "text-red-700" : "text-foreground/55"}`}>
                    ← {tr.name} {tr.isError ? "(error)" : ""}
                  </div>
                  <pre className="mt-1 whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/65">{tr.preview}</pre>
                </div>
              ))}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
