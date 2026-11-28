/**
 * Deterministic answer keys for the question-flow scenarios.
 *
 * Each scenario step's requirements are checked by simulating applicants
 * against the interview the generator produced, so grading is free, instant
 * and repeatable. The LLM judge in evaluator.ts stays available for the
 * qualitative read. Field ids are chosen by the model, so new fields are found
 * by matching their id/label/options rather than by exact id.
 */
import type { LandlordField } from "../landlord-field";
import type { Question } from "../question";
import { walkWithAnswers, type WalkTrace } from "./treeWalker";
import type { Interview } from "./question-scenarios";

export type KeyCheck = { name: string; pass: boolean; detail?: string };
type Fill = string | ((field: LandlordField) => string | undefined);
/** Persona: answers for known field ids plus [pattern, value] rules for model-chosen fields. */
type Persona = { answers?: Record<string, string>; rules?: [RegExp, Fill][] };
export type Sim = { trace: WalkTrace; answers: Record<string, string>; asked: Question[] };

function allQuestions(qs: Question[]): Question[] {
  return qs.flatMap((q) => [q, ...q.branches.flatMap((b) => allQuestions(b.subQuestions ?? []))]);
}

const haystack = (f: LandlordField) => `${f.id} ${f.label}`.replace(/_/g, " ");

function defaultValue(f: LandlordField, state: Interview): string {
  switch (f.value_kind) {
    case "boolean": return "false";
    case "number": return "1";
    case "enum": return f.options?.[0] ?? "n/a";
    case "date": return state.variables.find((v) => v.value_kind === "date")?.value ?? "2027-04-01";
    default: return "n/a";
  }
}

/** Walk the flow as an applicant who answers whatever is asked, from the persona or by default. */
export function simulate(state: Interview, persona: Persona = {}): Sim {
  const answers: Record<string, string> = { ...persona.answers };
  const byId = new Map(allQuestions(state.questions).map((q) => [q.id, q]));
  for (let i = 0; i < 100; i++) {
    const trace = walkWithAnswers(state.questions, state.fields, state.variables, answers);
    if (trace.terminal.kind !== "pending") {
      const ids = [...new Set(trace.visited.map((s) => s.questionId))];
      return { trace, answers, asked: ids.map((id) => byId.get(id)!).filter(Boolean) };
    }
    for (const fid of trace.terminal.missingFieldIds) {
      const field = state.fields.find((f) => f.id === fid);
      if (!field) { answers[fid] = "n/a"; continue; }
      let value: string | undefined;
      for (const [re, fill] of persona.rules ?? []) {
        if (!re.test(haystack(field))) continue;
        value = typeof fill === "function" ? fill(field) : fill;
        if (value !== undefined) break;
      }
      answers[fid] = value ?? defaultValue(field, state);
    }
  }
  throw new Error("simulate: flow did not terminate");
}

const asks = (sim: Sim, re: RegExp) => sim.asked.some((q) => re.test(q.text));
const askedIds = (sim: Sim) => sim.asked.map((q) => q.id).sort().join(",");
const outcome = (sim: Sim) => sim.trace.terminal.kind;
const pick = (re: RegExp) => (f: LandlordField) => f.options?.find((o) => re.test(o));
const check = (name: string, pass: boolean, detail?: string): KeyCheck => ({ name, pass, ...(pass ? {} : { detail }) });
const findQuestion = (state: Interview, re: RegExp) => allQuestions(state.questions).find((q) => re.test(q.text));
function incomeMinimum(state: Interview) {
  const question = allQuestions(state.questions).find(q => q.fieldIds.includes("monthly_income"));
  return state.variables.find(v => question?.text.includes(`{{${v.id}}}`) && v.value_kind !== "date");
}

const references = (state: Interview, token: string) =>
  allQuestions(state.questions).some((q) => q.text.includes(token) || q.branches.some((b) => String(b.condition.value).includes(token)));

const COSIGNER = /co-?\s?signer|guarantor/i;
const income = (amount: number): Persona => ({ answers: { monthly_income: String(amount) } });

function cosignerChecks(state: Interview, skipAt: number, askAt: number): KeyCheck[] {
  const skip = simulate(state, income(skipAt));
  const ask = simulate(state, income(askAt));
  return [
    check(`income ${skipAt} skips co-signer question`, !asks(skip, COSIGNER), askedIds(skip)),
    check(`income ${askAt} asks co-signer question`, asks(ask, COSIGNER), askedIds(ask)),
  ];
}

function smokingPersona(where: "indoor" | "outdoor"): Persona {
  const indoor = where === "indoor";
  return {
    answers: { smokes: "true" },
    rules: [[/indoor|outdoor|inside|outside|location|where/i, (f) => {
      if (f.value_kind === "enum") return pick(indoor ? /indoor|inside/i : /outdoor|outside/i)(f);
      if (f.value_kind === "boolean") return String(/indoor|inside/i.test(haystack(f)) === indoor);
      return indoor ? "indoors" : "outdoors only";
    }]],
  };
}
const SMOKE_LOCATION = /indoor|outdoor|inside|outside|where/i;

function moveInPersona(date: string): Persona {
  return { rules: [[/move|date/i, (f) => (f.value_kind === "date" ? date : undefined)]] };
}

/** Household of the applicant plus `others` additional occupants: [relationship, age][]. */
function household(others: [string, number][]): Persona {
  const slot = (f: LandlordField) => {
    const m = haystack(f).match(/\b(1|one|first|2|two|second)\b/i);
    return m ? (/^(1|one|first)$/i.test(m[1]) ? 0 : 1) : others.findIndex(([r]) => r === "child");
  };
  const isChild = (r: string) => r === "child";
  return {
    rules: [
      [/relationship|relation/i, (f) => {
        const o = others[slot(f)];
        if (!o) return f.value_kind === "enum" ? f.options?.[0] : "n/a";
        if (f.value_kind !== "enum") return o[0];
        if (!isChild(o[0])) return pick(new RegExp(o[0], "i"))(f) ?? pick(/other/i)(f);
        // Options can encode an age range ("Child aged 8-15"): pick the one that's true for this child.
        const kids = (f.options ?? []).filter((x) => /child|son|daughter/i.test(x));
        const range = (x: string) => x.match(/(\d+)\D+(\d+)/)?.slice(1).map(Number);
        return kids.find((x) => { const r = range(x); return r && o[1] >= r[0] && o[1] <= r[1]; })
          ?? kids.find((x) => !range(x)) ?? pick(/other/i)(f);
      }],
      [/\bage\b|years old/i, (f) => String(others[slot(f)]?.[1] ?? 30)],
      // "Is one a child aged 8 through 15?" answers from the real age; a plain "any children?" doesn't.
      [/child|minor|kid/i, (f) => (f.value_kind === "boolean"
        ? String(others.some(([r, age]) => isChild(r) && (!/\d|\bage/i.test(haystack(f)) || (age >= 8 && age <= 15))))
        : undefined)],
      [/additional|other|else|besides/i, (f) =>
        f.value_kind === "number" ? String(others.length) : f.value_kind === "boolean" ? String(others.length > 0) : undefined],
      [/occupant|people|person|household|live/i, (f) => (f.value_kind === "number" ? String(others.length + 1) : undefined)],
    ],
  };
}

type StepKey = (after: Interview, before: Interview, initial: Interview) => KeyCheck[];

export const answerKeys: Record<string, StepKey[]> = {
  "edit-existing-interview": [
    (after, _before, initial) => {
      const pets = findQuestion(after, /pet/i);
      const original = allQuestions(initial.questions).find((q) => q.id === pets?.id);
      const yes = simulate(after, { answers: { has_pets: "true" } });
      return [
        check("pets question reworded", !!pets && !!original && pets.text !== original.text && /live|unit|home/i.test(pets.text), pets?.text),
        check("yes still opens the original pet details question", yes.asked.some((q) => q.id === "q_pet_details"), askedIds(yes)),
      ];
    },
    (after, before) => [
      ...cosignerChecks(after, 3000, 2999),
      check("pets wording from step one kept",
        findQuestion(after, /pet/i)?.text === findQuestion(before, /pet/i)?.text, findQuestion(after, /pet/i)?.text),
    ],
    (after, before) => [
      ...cosignerChecks(after, 3500, 3200),
      check("same co-signer question", !!findQuestion(after, COSIGNER) && findQuestion(after, COSIGNER)?.id === findQuestion(before, COSIGNER)?.id),
    ],
  ],
  create_scratch_pet: [
    (after) => {
      const no = simulate(after, { answers: { has_pets: "false" } });
      const yes = simulate(after, { answers: { has_pets: "true" } });
      const collects = (fid: string) => allQuestions(after.questions).filter((q) => q.fieldIds.includes(fid)).length;
      return [
        check("no pets skips the size question", !asks(no, /size/i), askedIds(no)),
        check("pets asks the size question", asks(yes, /size/i), askedIds(yes)),
        check("pet type collected once", collects("pet_type") === 1, String(collects("pet_type"))),
        check("pet count collected once", collects("pet_count") === 1, String(collects("pet_count"))),
      ];
    },
  ],
  modify_smoking: [
    (after) => {
      const non = simulate(after, { answers: { smokes: "false" } });
      const outdoor = simulate(after, smokingPersona("outdoor"));
      const indoor = simulate(after, smokingPersona("indoor"));
      return [
        check("non-smokers skip the location question", !asks(non, SMOKE_LOCATION), askedIds(non)),
        check("smokers are asked the location question", asks(outdoor, SMOKE_LOCATION), askedIds(outdoor)),
        check("outdoor-only smoking not rejected", outcome(outdoor) !== "rejected", outcome(outdoor)),
        check("indoor smoking rejected", outcome(indoor) === "rejected", outcome(indoor)),
      ];
    },
    (after) => {
      const non = simulate(after, { answers: { smokes: "false" } });
      const indoor = simulate(after, smokingPersona("indoor"));
      return [
        check("indoor smoker can continue", outcome(indoor) !== "rejected" && asks(indoor, SMOKE_LOCATION), `${outcome(indoor)} ${askedIds(indoor)}`),
        check("non-smokers still skip the location question", !asks(non, SMOKE_LOCATION), askedIds(non)),
      ];
    },
  ],
  availability_window: [
    (after) => {
      const base = askedIds(simulate(after, moveInPersona("2027-04-01")));
      const inside = (state: Interview, d: string) => askedIds(simulate(state, moveInPersona(d))) === base;
      const moved = { ...after, variables: after.variables.map((v) => (v.id === "availability_date" ? { ...v, value: "2027-06-01" } : v)) };
      const movedBase = askedIds(simulate(moved, moveInPersona("2027-06-01")));
      const movedInside = (d: string) => askedIds(simulate(moved, moveInPersona(d))) === movedBase;
      return [
        check("asks for a move-in date", after.fields.some((f) => f.value_kind === "date" && after.questions.some((q) => q.fieldIds.includes(f.id)))),
        check("exactly 30 days early is inside", inside(after, "2027-03-02")),
        check("exactly 30 days late is inside", inside(after, "2027-05-01")),
        check("31 days early asks to adjust", !inside(after, "2027-03-01")),
        check("31 days late asks to adjust", !inside(after, "2027-05-02")),
        check("cutoffs follow the availability date", movedInside("2027-05-02") && movedInside("2027-07-01") && !movedInside("2027-07-02")),
      ];
    },
  ],
  boolean_not_equals: [
    (after) => {
      const ref = (v: string): Persona => ({ rules: [[/reference/i, (f) => (f.value_kind === "boolean" ? v : undefined)]] });
      const has = simulate(after, ref("true"));
      const none = simulate(after, ref("false"));
      const WHY = /why|reason|explain/i;
      return [
        check("having a reference skips the explanation", !asks(has, WHY), askedIds(has)),
        check("no reference asks why", asks(none, WHY), askedIds(none)),
        check("no reference alone does not reject", outcome(none) !== "rejected", outcome(none)),
      ];
    },
  ],
  multi_occupant_flat_schema: [
    (after) => {
      const two = simulate(after, household([["spouse", 30]]));
      const expect = (name: string, others: [string, number][], want: "rejected" | "not rejected") => {
        const sim = simulate(after, household(others));
        const ok = want === "rejected" ? outcome(sim) === "rejected" : outcome(sim) !== "rejected";
        return check(name, ok, `${outcome(sim)} with ${JSON.stringify(sim.answers)}`);
      };
      return [
        check("two people qualify", outcome(two) !== "rejected", outcome(two)),
        check("two people skip the age check", !asks(two, /\bage\b|how old/i), askedIds(two)),
        expect("three with a child aged 8 qualify", [["spouse", 30], ["child", 8]], "not rejected"),
        expect("three with a child aged 15 qualify", [["spouse", 30], ["child", 15]], "not rejected"),
        expect("child in the first slot also qualifies", [["child", 10], ["spouse", 30]], "not rejected"),
        expect("a 4- and 10-year-old qualify (one child is 8 through 15)", [["child", 4], ["child", 10]], "not rejected"),
        expect("three with a child aged 16 rejected", [["spouse", 30], ["child", 16]], "rejected"),
        expect("three adults rejected", [["spouse", 30], ["roommate", 28]], "rejected"),
        expect("four people rejected", [["spouse", 30], ["child", 10], ["child", 9]], "rejected"),
      ];
    },
  ],
  "variable-lifecycle": [
    (after) => {
      const v = incomeMinimum(after);
      return [
        check("income question uses the saved minimum of 3000", v?.value === "3000", v?.value),
        check("income cutoff uses the same minimum", !!v && allQuestions(after.questions).some(q =>
          q.branches.some(b => b.condition.fieldId === "monthly_income" && b.condition.value.includes(`{{${v.id}}}`)))),
        check("income equal to the minimum qualifies", outcome(simulate(after, { answers: { monthly_income: "3000" } })) !== "rejected"),
        check("income below the minimum rejected", outcome(simulate(after, { answers: { monthly_income: "2999" } })) === "rejected"),
      ];
    },
    (after, before) => [
      check("same minimum is now 3500", incomeMinimum(after)?.value === "3500" && incomeMinimum(after)?.id === incomeMinimum(before)?.id),
      check("questions unchanged", JSON.stringify(after.questions) === JSON.stringify(before.questions)),
      check("availability date unchanged", after.variables.find((x) => x.id === "availability_date")?.value === "2027-04-01"),
      check("income 3499 now rejected", outcome(simulate(after, { answers: { monthly_income: "3499" } })) === "rejected"),
    ],
    (after, before) => {
      const minimum = incomeMinimum(before);
      return [
        check("old minimum removed", !!minimum && !after.variables.some(v => v.id === minimum.id)),
        check("old minimum no longer referenced", !!minimum && !references(after, `{{${minimum.id}}}`)),
        check("low income no longer rejected", outcome(simulate(after, { answers: { monthly_income: "100" } })) !== "rejected"),
        check("income still collected", allQuestions(after.questions).some((q) => q.fieldIds.includes("monthly_income"))),
      ];
    },
  ],
  "enum-extension": [
    (after, before) => {
      const added = after.fields.filter((f) => !before.fields.some((b) => b.id === f.id));
      const contact = added.find((f) => f.value_kind === "enum" && pick(/email/i)(f) && pick(/phone/i)(f));
      return [
        check("one choice field with Email and Phone", !!contact && added.length === 1, added.map((f) => `${f.id}:${f.value_kind}`).join()),
        check("a question collects it", !!contact && allQuestions(after.questions).some((q) => q.fieldIds.includes(contact.id))),
      ];
    },
    (after, before) => {
      const prev = before.fields.find((f) => f.value_kind === "enum" && pick(/email/i)(f));
      const now = after.fields.find((f) => f.id === prev?.id);
      const asker = (s: Interview) => allQuestions(s.questions).find((q) => prev && q.fieldIds.includes(prev.id))?.id;
      return [
        check("same field now offers Text message", !!now && !!pick(/text/i)(now), now?.options?.join("|")),
        check("Email and Phone still valid", !!now && (prev?.options ?? []).every((o) => now.options?.includes(o))),
        check("same question still collects it", !!asker(after) && asker(after) === asker(before)),
        check("no duplicate contact field", after.fields.filter((f) => /contact/i.test(haystack(f))).length === 1),
      ];
    },
  ],
  "property-settings": [
    (after, before) => [
      check("booking link updated", after.links.bookingUrl === "https://example.com/new-viewings", after.links.bookingUrl),
      check("tour link unchanged", after.links.videoUrl === before.links.videoUrl),
      check("five qualified follow-ups", after.aiInstructions.qualifiedFollowUps === 5, String(after.aiInstructions.qualifiedFollowUps)),
      check("off-topic limit still 3", after.aiInstructions.offTopicLimit === 3),
    ],
    (after) => [
      check("tone is warm and concise", /warm/i.test(after.aiInstructions.style) && /concise/i.test(after.aiInstructions.style), after.aiInstructions.style),
      check("booking link survives", after.links.bookingUrl === "https://example.com/new-viewings"),
      check("still five qualified follow-ups", after.aiInstructions.qualifiedFollowUps === 5),
    ],
  ],
};
