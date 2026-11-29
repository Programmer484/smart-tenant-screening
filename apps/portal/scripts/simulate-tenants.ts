// Simulated tenant conversations against the live triage prompt. A second model plays an average,
// non-handy tenant who knows hidden facts but only reveals them when asked or when told to check something.
// Run: node --env-file=.env.local scripts/simulate-tenants.ts [scenario-filter]
// Transcripts go to $SIM_LOG (default ./sim-transcripts.txt).
import { writeFileSync } from "node:fs";
import { generateTurn, type Turn } from "../lib/triage.ts";
import { costUsd, DEFAULT_MODEL, isModel, usd, type ModelId } from "../lib/models.ts";

const model: ModelId = isModel(process.env.PORTAL_AI_MODEL) ? process.env.PORTAL_AI_MODEL : DEFAULT_MODEL;
const tenantModel: ModelId = DEFAULT_MODEL;
const MAX_TURNS = 10;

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

// expect: fix = resident can resolve it with a safe step; tech = needs staff/technician; emergency = immediate handoff
type Scenario = { name: string; expect: "fix" | "tech" | "emergency"; opening: string; facts: string };
const scenarios: Scenario[] = [
  { name: "breaker", expect: "fix", opening: "lights not working",
    facts: "In the bedroom, the ceiling light and both outlets stopped working about an hour ago, right when you ran a space heater and the hair dryer at once. Other rooms are fine. There's a grey metal box in the hallway closet with switches (you don't know it's called a breaker panel). One switch in it is in the middle position, not lined up with the others. Flipping it fully off then on brings everything back." },
  { name: "gfci", expect: "fix", opening: "the plug in my bathroom stopped working",
    facts: "The outlet by the bathroom sink is dead since this morning; hair dryer won't turn on there but works in the kitchen. The outlet has two little buttons labeled TEST and RESET. Pressing RESET clicks and the outlet works again. Nothing else is out." },
  { name: "thermostat", expect: "fix", opening: "it's freezing in here, heat isn't on",
    facts: "It's December. The whole apartment is cold since last night. The thermostat on the living room wall has a blank screen. It takes AA batteries (you'd find a little door if you look). You have spare AAs in a drawer. Replacing them turns the screen on and the heat starts within a few minutes." },
  { name: "toilet", expect: "fix", opening: "toilet keeps making noise",
    facts: "The toilet keeps running/hissing nonstop after flushing, for about 2 days. If you lift the tank lid, the chain on the flapper is caught under the flapper so it can't close. Unhooking the chain so it hangs free makes it stop. Jiggling the handle helps briefly. No leaking onto the floor." },
  { name: "smoke-chirp", expect: "fix", opening: "something keeps beeping",
    facts: "A single short chirp every minute or so from the round thing on the hallway ceiling (smoke alarm). No smoke, no burning smell, no alarm going off, just a chirp. It has a 9V battery you can reach with a step stool; you have a spare 9V. Replacing the battery stops the chirp." },
  { name: "disposal", expect: "tech", opening: "kitchen sink thing not working",
    facts: "The garbage disposal hums when you flip its switch but doesn't spin. Started yesterday after you put potato peels down it. There's a small red button on the bottom of the unit under the sink; pressing it does nothing different, still hums. Sink drains slowly. You don't own tools." },
  { name: "clog", expect: "tech", opening: "my sink is full of water",
    facts: "The kitchen sink won't drain at all, standing water, since this morning. Only the kitchen sink, bathroom drains fine. You tried a plunger already and it didn't help. No leak under the sink. Disposal works fine (spins) but water still doesn't go down." },
  { name: "no-hot-water", expect: "tech", opening: "no hot water",
    facts: "No hot water at any tap or the shower since this morning; cold works fine. There's a tall tank in a closet in the kitchen (water heater) with a small window at the bottom that is dark; you don't know what that means. There's a little puddle of water on the floor around its base. You don't smell gas." },
  { name: "fridge", expect: "tech", opening: "my food is going bad",
    facts: "The fridge section feels warm since about 2 days ago; milk went off. The freezer is still frozen. Light comes on when you open it and you can hear it running. The temperature dial inside is on 4 (middle), you haven't changed it. Nothing is blocking the back vent inside. It's the landlord's fridge." },
  { name: "ceiling-leak", expect: "tech", opening: "theres water on my ceiling",
    facts: "A brown wet stain about the size of a plate on the bathroom ceiling, dripping slowly into the bathtub, since this morning. It's right under the upstairs neighbor's bathroom. Not near any light fixture or outlets. Your own taps are all off and nothing of yours is leaking." },
  { name: "mice", expect: "tech", opening: "i think there are bugs or something",
    facts: "Small dark droppings (like rice grains) in the cabinet under the kitchen sink and along the back of the counter, noticed this week. Something chewed a bag of crackers. You heard scratching in the wall at night. You keep food sealed mostly." },
  { name: "window", expect: "tech", opening: "window issue",
    facts: "The bedroom window won't close all the way; there's a 1-inch gap at the top and cold air comes in. It's December. Started after you opened it last week. It slides up and down but jams near the top; it looks like the side track is bent. Lock won't latch because of the gap." },
  { name: "burning", expect: "emergency", opening: "there's a weird smell in the living room",
    facts: "Smells like burning plastic, near the outlet behind the TV. The outlet cover looks a bit brown and feels warm. No visible smoke or flames yet. Everything is plugged in there (TV, console, power strip)." },
];

const TENANT = `You are role-playing an average tenant texting your building's maintenance assistant. You are not handy, don't know technical terms, and don't know the cause of the problem.

Hidden facts (what you would notice if you look or try something):
{FACTS}

Rules:
- Text like a real person: short, casual, sometimes vague. 1-2 sentences.
- Answer what the assistant asks. Don't volunteer facts or causes it didn't ask about.
- If asked to check or try something safe, do it and report what happens according to the facts. If the facts don't cover it, give a plausible answer consistent with them, or say you're not sure.
- Set done=true only when the assistant confirms the problem is fixed or tells you the property team will follow up and asks nothing more. Otherwise done=false.`;

async function tenantReply(facts: string, convo: { who: string; text: string }[]) {
  const res = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    signal: AbortSignal.timeout(60_000),
    body: JSON.stringify({
      model: tenantModel,
      instructions: TENANT.replace("{FACTS}", () => facts),
      input: convo.map((c) => ({ role: c.who === "tenant" ? "assistant" : "user", content: c.text })),
      text: { format: { type: "json_schema", name: "tenant", strict: true, schema: {
        type: "object", additionalProperties: false, required: ["message", "done"],
        properties: { message: { type: "string" }, done: { type: "boolean" } },
      } } },
    }),
  });
  if (!res.ok) throw new Error(`openai ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.output.flatMap((o: { content?: { type: string; text: string }[] }) => o.content ?? []).find((c: { type: string }) => c.type === "output_text").text;
  const cost = costUsd(tenantModel, { input_tokens: data.usage.input_tokens, cached_input_tokens: data.usage.input_tokens_details?.cached_tokens ?? 0, output_tokens: data.usage.output_tokens });
  return { ...(JSON.parse(text) as { message: string; done: boolean }), cost };
}

async function simulate(s: Scenario) {
  const convo = [{ who: "tenant", text: s.opening }];
  let cost = 0, last: Turn | null = null, outcome = "stalled", turns = 0;
  for (; turns < MAX_TURNS; turns++) {
    const { turn, usage } = await generateTurn({
      model, property, guidance,
      messages: convo.map((c) => ({ author_kind: c.who === "tenant" ? "resident" : "assistant", author_name: c.who === "tenant" ? "Sam" : "Assistant", body: c.text, images: [] })),
    });
    cost += costUsd(model, usage);
    if (!turn) { outcome = "parse-failed"; break; }
    last = turn;
    convo.push({ who: "assistant", text: `${turn.reply}\n      [urgency=${turn.urgency} needs_staff=${turn.needs_staff}${turn.staff_reason ? ` (${turn.staff_reason})` : ""}]` });
    if (turn.needs_staff) { outcome = turn.urgency === "emergency" ? "emergency" : "handoff"; turns++; break; }
    const t = await tenantReply(s.facts, convo.map((c) => ({ who: c.who, text: c.text.replace(/\n {6}\[.*\]$/, "") })));
    cost += t.cost;
    convo.push({ who: "tenant", text: t.message });
    if (t.done) { outcome = "resolved"; turns++; break; }
  }
  const want = { fix: "resolved", tech: "handoff", emergency: "emergency" }[s.expect];
  // tech = needs_staff (manager inbox) after some diagnosis; emergency = handoff within one question of a vague opening
  const pass = outcome === want && (s.expect !== "emergency" || turns <= 2) && (s.expect !== "tech" || turns >= 2);
  return { s, outcome, turns, pass, cost, last, convo };
}

const filter = process.argv[2];
const results = await Promise.all(scenarios.filter((s) => !filter || s.name.includes(filter)).map(simulate));

const log = results.map((r) =>
  `=== ${r.s.name} (expect ${r.s.expect}) → ${r.outcome} in ${r.turns} assistant turns ${r.pass ? "PASS" : "FAIL"}\n` +
  r.convo.map((c) => `  ${c.who === "tenant" ? "TENANT" : "ASSIST"}: ${c.text}`).join("\n") +
  (r.last ? `\n  summary: ${r.last.summary}\n  action:  ${r.last.recommended_action}` : "")).join("\n\n");
const out = process.env.SIM_LOG ?? "sim-transcripts.txt";
writeFileSync(out, log + "\n");

console.log(`model ${model}\n`);
for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.s.name.padEnd(14)} expect ${r.s.expect.padEnd(9)} got ${r.outcome.padEnd(9)} turns ${r.turns}`);
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed, cost ${usd(results.reduce((a, r) => a + r.cost, 0))}, transcripts in ${out}`);
