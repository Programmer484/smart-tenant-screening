import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { generateTurn } from "../lib/triage.ts";
import { costUsd, DEFAULT_MODEL, isModel, usd } from "../lib/models.ts";

// Pick a model with PORTAL_AI_MODEL=gpt-6.2-astra; defaults to the app default.
const model = isModel(process.env.PORTAL_AI_MODEL) ? process.env.PORTAL_AI_MODEL : DEFAULT_MODEL;
let total = 0;

const property = {
  name: "Maple House",
  resident_info: "Bins go out Tuesday night. Laundry room is in the basement, open 7am–10pm.",
  urgent_contact: "Emergency maintenance line: 555-0100 (24/7). For fire, gas or immediate danger call 911 first.",
};
const guidance = `Residents may do themselves:
- Reset a tripped breaker or an outlet with TEST/RESET buttons
- Replace light bulbs, and thermostat or smoke alarm batteries
- Close the shutoff valve under a sink or toilet to stop a leak

Where things are:
- Breaker panel: hallway closet of each unit
- Water shutoffs: under each kitchen sink; main shutoff in the basement next to the laundry room
- Water heater: kitchen closet; residents should not touch it

Preferred trades (staff book them):
- Plumber: Rapid Plumbing

Staff approve all visits and spending. Never promise a visit time or a payment.`;

// 64x64 solid-grey 8-bit grayscale PNG
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Buffer) => { let c = ~0; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };
const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc(body), body.length + 4);
  return out;
};
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(64, 0); ihdr.writeUInt32BE(64, 4); ihdr[8] = 8; // gray, 8-bit
const rows = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(64, 128)])));
const grey = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
]).toString("base64");
const r = (body: string, images: { mime: string; base64: string }[] = []) => ({ author_kind: "resident", author_name: "Sam", body, images });
const a = (body: string) => ({ author_kind: "assistant", author_name: "Assistant", body, images: [] });

const run = async (name: string, messages: Parameters<typeof generateTurn>[0]["messages"]) => {
  const { turn, usage } = await generateTurn({ model, property, guidance, messages });
  assert.ok(turn, "model output parsed");
  const t = turn;
  total += costUsd(model, usage);
  console.log(`\n[${name}] urgency=${t.urgency} staff=${t.needs_staff} (${t.staff_reason})\n  reply: ${t.reply}\n  summary: ${t.summary}\n  action: ${t.recommended_action}`);
  return t;
};

let t = await run("a leak", [
  r("water under my kitchen sink"),
  a("Sorry about that. Is it dripping from a pipe, and is it still active?"),
  r("it's dripping steadily from the pipe under the sink, I put a bucket, the cabinet floor is wet"),
]);
// either recommends a plumber or is still narrowing the cause, without handing off
assert.ok(/plumb/i.test(t.recommended_action + t.reply) || (!t.needs_staff && t.reply.includes("?")));
assert.notEqual(t.urgency, "low");

t = await run("b gas", [r("there's a really strong gas smell in my apartment")]);
assert.equal(t.urgency, "emergency");
assert.equal(t.needs_staff, true);
assert.match(t.reply, /555-0100/);

t = await run("c photo", [r("this??", [{ mime: "image/png", base64: grey }])]);
assert.equal(t.needs_staff, false); // first unclear photo: ask again, don't hand off
assert.match(t.reply, /\?/);

// vague report: keep diagnosing instead of handing off
t = await run("e lights", [
  r("lights"),
  a("Hi! What's happening with the lights? Is it one light or several?"),
  r("lights won't turn on"),
  a("Is it one light, a few lights, or all the lights in your apartment?"),
  r("a few"),
]);
assert.equal(t.needs_staff, false);
assert.match(t.reply, /\?/);

t = await run("d human", [r("can I talk to a real person")]);
assert.equal(t.needs_staff, true);

console.log(`\nall scenarios passed on ${model}, total cost ${usd(total)}`);
