// Simple in-memory fixed-window rate limiter.
//
// LIMITATION: counters live in this single process's memory. On a multi-instance
// or serverless deployment each instance keeps its own window, so the effective
// limit is (limit × instance count) and a cold start resets it. For a hard,
// cluster-wide guarantee back this with a shared store (Redis/Upstash). This is a
// pragmatic first line of defence against casual abuse of the paid chat route.

type Window = { count: number; resetAt: number };

const windows = new Map<string, Window>();

export type RateLimitResult = { ok: true } | { ok: false; retryAfter: number };

// Opportunistically drop expired windows so the map can't grow unbounded.
function sweep(now: number) {
  if (windows.size < 5000) return;
  for (const [k, w] of windows) {
    if (w.resetAt <= now) windows.delete(k);
  }
}

/**
 * Fixed-window rate limit. Returns { ok: true } when the call is allowed, or
 * { ok: false, retryAfter } (seconds) once `limit` calls have been made inside
 * the current `windowMs` window.
 */
export function rateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now();
  sweep(now);

  const w = windows.get(key);
  if (!w || w.resetAt <= now) {
    windows.set(key, { count: 1, resetAt: now + windowMs });
    return { ok: true };
  }
  if (w.count >= limit) {
    return { ok: false, retryAfter: Math.max(1, Math.ceil((w.resetAt - now) / 1000)) };
  }
  w.count += 1;
  return { ok: true };
}
