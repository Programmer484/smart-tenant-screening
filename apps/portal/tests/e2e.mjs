// End-to-end check against a running portal (npm start) + seeded local Supabase. Calls the real model.
// Run from portal/: node --env-file=.env.local tests/e2e.mjs
import assert from "node:assert/strict";
import { deflateSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";

const APP = process.env.APP_URL ?? "http://localhost:3001";
const URL_ = process.env.NEXT_PUBLIC_SUPABASE_URL, ANON = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sign in and build the @supabase/ssr session cookie (chunked like the library does).
async function login(email) {
  const sb = createClient(URL_, ANON, { auth: { persistSession: false } });
  const { data, error } = await sb.auth.signInWithPassword({ email, password: "tefi" });
  if (error) throw error;
  const name = `sb-${new URL(URL_).hostname.split(".")[0]}-auth-token`;
  const value = "base64-" + Buffer.from(JSON.stringify(data.session)).toString("base64url");
  const chunks = value.match(/.{1,3180}/g);
  const cookie = chunks.length === 1 ? `${name}=${value}` : chunks.map((c, i) => `${name}.${i}=${c}`).join("; ");
  const call = (path, body) => fetch(APP + path, {
    method: body === undefined ? "GET" : "POST", redirect: "manual",
    headers: { cookie, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { sb, call, json: async (path, body) => (await call(path, body)).json() };
}

function png() { // 32x32 solid blue-grey PNG
  const crc = (b) => { let c = ~0; for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); } return ~c >>> 0; };
  const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]); const o = Buffer.alloc(4); o.writeUInt32BE(d.length); const c = Buffer.alloc(4); c.writeUInt32BE(crc(b)); return Buffer.concat([o, b, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(32, 0); ihdr.writeUInt32BE(32, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = Buffer.concat(Array.from({ length: 32 }, () => Buffer.concat([Buffer.from([0]), Buffer.from(Array(32).fill([90, 110, 140]).flat())])));
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

async function waitFor(user, id, pred, ms = 90000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(1500)) {
    const d = await user.json(`/api/issues/${id}`);
    if (pred(d)) return d;
  }
  throw new Error("timed out");
}

const [rita, ray, alex, sam, olive] = await Promise.all(
  ["resident1a", "resident2b", "manager1", "manager2", "owner2"].map((n) => login(`${n}@example.com`)));

// Resident reports a leak with a photo.
const opening = { tenancyId: "00000000-0000-0000-0000-00000000e001", clientId: crypto.randomUUID(), message: "I have a question about my kitchen sink." };
const { id } = await rita.json("/api/issues", opening);
assert.ok(id, "issue created");
assert.equal((await rita.json("/api/issues", opening)).id, id, "retry opens the same chat");
const opened = await waitFor(rita, id, d => d.issue.title !== opening.message && d.messages.some(m => m.author_kind === "assistant"));
assert.equal(opened.messages.filter(m => m.author_kind === "resident").length, 1);
assert.equal(opened.messages[0].body, opening.message);
const path = `${id}/${crypto.randomUUID()}.png`;
const up = await rita.sb.storage.from("portal-attachments").upload(path, png(), { contentType: "image/png" });
assert.equal(up.error, null, "photo uploaded");
const clientId = crypto.randomUUID();
const msg = { clientId, body: "Water is dripping steadily from the pipe under my kitchen sink. The cabinet floor is wet.", paths: [path] };
const first = await rita.json(`/api/issues/${id}/messages`, msg);
assert.equal(first.inserted, true, "message persisted");
assert.equal((await rita.json(`/api/issues/${id}/messages`, msg)).inserted, false, "retry deduplicated");
console.log("ok: report with photo persisted, retry deduplicated");

const triaged = await waitFor(rita, id, (d) => d.messages.filter((m) => m.author_kind === "assistant").length > 1 || d.issue.responder !== "assistant");
const reply = triaged.messages.findLast((m) => m.author_kind === "assistant");
console.log("assistant:", reply?.body.slice(0, 300).replace(/\n/g, " "));
console.log("triage:", { urgency: triaged.issue.urgency, responder: triaged.issue.responder, action: triaged.issue.recommended_action });
assert.ok(reply, "assistant replied");

// Access boundaries.
assert.equal((await rita.call(`/api/attachments/${path}`)).status, 200, "resident sees her photo");
for (const [who, u] of [["other resident", ray], ["unrelated manager", olive]]) {
  assert.notEqual((await u.call(`/api/issues/${id}`)).status, 200, `${who} cannot open the thread`);
  assert.equal((await u.call(`/api/attachments/${path}`)).status, 404, `${who} cannot open the photo`);
  const direct = await u.sb.storage.from("portal-attachments").download(path);
  assert.ok(direct.error, `${who} cannot download the photo directly`);
  const rows = await u.sb.schema("portal").from("messages").select("id").eq("issue_id", id);
  assert.equal(rows.data?.length ?? 0, 0, `${who} cannot query messages directly`);
}
for (const u of [alex, sam]) assert.equal((await u.call(`/api/issues/${id}`)).status, 200, "assigned manager reads the thread");
assert.equal((await alex.call(`/api/attachments/${path}`)).status, 200, "manager sees the photo");
assert.equal((await (await fetch(`${APP}/api/issues/${id}`)).status), 401, "anonymous rejected");
console.log("ok: residents and unrelated staff blocked; both managers can read");

// Simultaneous claims: exactly one wins.
const claims = await Promise.all([alex.json(`/api/issues/${id}/takeover`, {}), sam.json(`/api/issues/${id}/takeover`, {})]);
assert.equal(claims.filter((c) => c.ok).length, 1, "exactly one claim wins");
console.log("ok: simultaneous claims ->", claims.map((c) => `${c.ok}/${c.manager_name}`).join(", "));
const holder = claims[0].ok ? alex : sam;
await holder.json(`/api/issues/${id}/messages`, { clientId: crypto.randomUUID(), body: "Thanks — I'm booking the plumber now." });

// Return to the assistant, then interrupt a pending reply.
await holder.call(`/api/issues/${id}/return`, {});
const before = (await rita.json(`/api/issues/${id}`)).messages.filter((m) => m.author_kind === "assistant").length;
await rita.json(`/api/issues/${id}/messages`, { clientId: crypto.randomUUID(), body: "It's getting worse now, water on the floor." });
await sam.json(`/api/issues/${id}/messages`, { clientId: crypto.randomUUID(), body: "Sam here — turn the valve under the sink clockwise, plumber is on the way." });
await sleep(30000); // long enough for the interrupted generation to finish
const after = await rita.json(`/api/issues/${id}`);
assert.equal(after.messages.filter((m) => m.author_kind === "assistant").length, before, "interrupted AI reply never published");
assert.equal(after.issue.responder, "manager");
console.log("ok: manager interrupted a pending AI reply");

// Pages render for each side; refresh shows the same history.
const home = await (await rita.call("/")).text();
assert.ok(home.includes("Maple House") && home.includes(id), "resident home shows property and report");
assert.ok((await (await alex.call("/inbox")).text()).includes(id), "inbox lists the issue");
assert.ok(!(await (await ray.call("/")).text()).includes(id), "other resident's home omits it");
const a = (await alex.json(`/api/issues/${id}`)).messages.map((m) => m.id).join();
assert.equal(a, after.messages.map((m) => m.id).join(), "both sides see the same history");
console.log("ok: pages render; both sides share one history");
console.log("PASS");
