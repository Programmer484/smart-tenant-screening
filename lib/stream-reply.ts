/**
 * Incremental extractor for the `reply` string value inside a streaming
 * tool-input JSON object (the `screen_response` tool's `{reply, end_conversation}`
 * input). Fed the per-delta `input_json_delta` fragments as they arrive, it
 * returns the newly-available *decoded* characters of the reply value each push.
 *
 * It is robust to:
 *  - key order (`reply` may not be the first key),
 *  - JSON string escapes (`\"` `\\` `\/` `\n` `\t` `\r` `\b` `\f` `\uXXXX`),
 *  - any of the above (including a `\uXXXX` sequence) split across chunk edges,
 *  - multi-byte / non-ASCII characters that appear literally in the value.
 *
 * Pure and side-effect-free — no network, no API key.
 */

export type ReplyExtractor = {
  /** Feed the next delta fragment of the tool-input JSON. Returns the newly
   *  decoded characters of the `reply` value (empty string until any arrive,
   *  and after the closing quote of the value). */
  push(partialJson: string): string;
};

const REPLY_KEY = '"reply"';

export function createReplyExtractor(): ReplyExtractor {
  let buf = "";
  let pos = 0;
  let phase: "seek" | "value" | "done" = "seek";

  /** Locate `"reply"` : `"` and position `pos` just past the opening quote.
   *  Returns true once the value has been entered, false if more input is
   *  needed (or a false-positive key match was skipped). */
  function seek(): boolean {
    const keyIdx = buf.indexOf(REPLY_KEY, pos);
    if (keyIdx < 0) return false;
    let i = keyIdx + REPLY_KEY.length;
    while (i < buf.length && /\s/.test(buf[i]!)) i++;
    if (i >= buf.length) return false; // wait for the colon
    if (buf[i] !== ":") {
      // Not a real key position; skip this occurrence and let a later push retry.
      pos = keyIdx + 1;
      return false;
    }
    i++;
    while (i < buf.length && /\s/.test(buf[i]!)) i++;
    if (i >= buf.length) return false; // wait for the opening quote
    if (buf[i] !== '"') {
      pos = keyIdx + 1;
      return false;
    }
    pos = i + 1;
    phase = "value";
    return true;
  }

  /** Decode from `pos` until the unescaped closing quote or the buffer runs
   *  out mid-token. Leaves `pos` at a safe re-entry point (the start of an
   *  incomplete escape, or one past the last consumed char). */
  function decodeValue(): string {
    let out = "";
    let i = pos;
    while (i < buf.length) {
      const ch = buf[i]!;
      if (ch === "\\") {
        if (i + 1 >= buf.length) {
          pos = i; // wait: need the escape's second char
          return out;
        }
        const esc = buf[i + 1]!;
        if (esc === "u") {
          if (i + 6 > buf.length) {
            pos = i; // wait: need all four hex digits
            return out;
          }
          const hex = buf.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 6;
            continue;
          }
          // Malformed \u — emit the 'u' literally and move on.
          out += "u";
          i += 2;
          continue;
        }
        switch (esc) {
          case '"': out += '"'; break;
          case "\\": out += "\\"; break;
          case "/": out += "/"; break;
          case "n": out += "\n"; break;
          case "t": out += "\t"; break;
          case "r": out += "\r"; break;
          case "b": out += "\b"; break;
          case "f": out += "\f"; break;
          default: out += esc; break;
        }
        i += 2;
        continue;
      }
      if (ch === '"') {
        phase = "done";
        pos = i + 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    pos = i;
    return out;
  }

  return {
    push(partialJson: string): string {
      buf += partialJson;
      if (phase === "seek") {
        if (!seek()) return "";
      }
      if (phase === "value") {
        return decodeValue();
      }
      return "";
    },
  };
}
