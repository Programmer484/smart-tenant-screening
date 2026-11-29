/**
 * Pure-function tests for createReplyExtractor in lib/stream-reply.ts
 * (no network / no API key).
 * Run: npx tsx scripts/test-stream-reply.ts
 */
import { createReplyExtractor } from "../lib/stream-reply";

let passed = 0;
let failed = 0;

function check(name: string, cond: boolean, detail?: unknown) {
  if (cond) {
    passed++;
    console.log(`  ok  - ${name}`);
  } else {
    failed++;
    console.error(`  FAIL - ${name}${detail !== undefined ? `\n        ${JSON.stringify(detail)}` : ""}`);
  }
}

/** Feed the extractor an ordered list of chunks and return the concatenated output. */
function feed(chunks: string[]): string {
  const ext = createReplyExtractor();
  let out = "";
  for (const c of chunks) out += ext.push(c);
  return out;
}

/** Split a string into fixed-size chunks (to exercise arbitrary chunk boundaries). */
function chunkify(s: string, size: number): string[] {
  const parts: string[] = [];
  for (let i = 0; i < s.length; i += size) parts.push(s.slice(i, i + size));
  return parts;
}

function expectReply(name: string, chunks: string[], expected: string) {
  const got = feed(chunks);
  check(name, got === expected, { got, expected });
}

// 1. Plain text, whole object in one push.
expectReply(
  "plain (single push)",
  [`{"reply":"Hello there","end_conversation":false}`],
  "Hello there",
);

// 2. Escapes: newline + escaped quote + escaped backslash + forward slash.
{
  const raw = `{"reply":"Line1\\nSay \\"hi\\" \\\\ path\\/x","end_conversation":false}`;
  expectReply("escapes", [raw], `Line1\nSay "hi" \\ path/x`);
}

// 3. Chunk split mid-escape (between the backslash and its second char).
expectReply(
  "split mid-escape (\\ | n)",
  [`{"reply":"a\\`, `nb","end_conversation":false}`],
  "a\nb",
);
expectReply(
  "split mid-escape (\\ | \")",
  [`{"reply":"x\\`, `"y","end_conversation":false}`],
  `x"y`,
);

// 4. Mid-\u sequence split across several boundaries.
expectReply(
  "split mid-\\u (\\u00 | e9)",
  [`{"reply":"caf\\u00`, `e9!","end_conversation":false}`],
  "café!",
);
expectReply(
  "split mid-\\u (byte-by-byte)",
  chunkify(`{"reply":"\\u2603 snow","end_conversation":false}`, 1),
  "☃ snow",
);

// 5. reply is NOT the first key.
expectReply(
  "reply-not-first-key",
  [`{"end_conversation":false,"reply":"second"}`],
  "second",
);
// reply-not-first, streamed one char at a time.
expectReply(
  "reply-not-first-key (char-by-char)",
  chunkify(`{"end_conversation":true,"reply":"later"}`, 1),
  "later",
);

// 6. Unicode literals in the value pass through untouched.
expectReply(
  "unicode literals",
  [`{"reply":"Café ☕ ሴ 你好","end_conversation":false}`],
  "Café ☕ ሴ 你好",
);
// Unicode literals streamed one char at a time.
expectReply(
  "unicode literals (char-by-char)",
  chunkify(`{"reply":"Café ☕ ሴ 你好","end_conversation":false}`, 1),
  "Café ☕ ሴ 你好",
);

// 7. Whole object streamed one char at a time (full mixed content).
{
  const raw = `{"reply":"Hi \\"there\\"\\n— café \\u2764","end_conversation":false}`;
  expectReply("mixed, char-by-char", chunkify(raw, 1), `Hi "there"\n— café ❤`);
}

// 8. Stops at the closing quote — trailing keys never leak into the reply.
expectReply(
  "stops at closing quote",
  [`{"reply":"done","end_conversation":true,"note":"reply text should not appear"}`],
  "done",
);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
