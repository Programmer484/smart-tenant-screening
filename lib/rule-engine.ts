import type { LandlordField } from "./landlord-field";
import type { PropertyVariable } from "./property";
import { resolveVarTokens } from "./condition-utils";

// Matches: {{key}}  or  {{key}} +/-/* N  or  {{key}} +/-/* {{key2}}
const EXPR_RE = /^\{\{([a-z][a-z0-9_]*)\}\}(?:\s*([+\-*])\s*(?:(\d+(?:\.\d+)?)|\{\{([a-z][a-z0-9_]*)\}\}))?$/;

/**
 * Rewrite arithmetic written inside the braces ("{{availability_date - 30}}")
 * to the supported form ("{{availability_date}} - 30"). Models write the former
 * naturally; left as-is it never resolves and compares as a raw string.
 */
export function canonicalExpr(expr: string): string {
  return expr.replace(
    /\{\{\s*([a-z][a-z0-9_]*)\s*([+\-*])\s*(\d+(?:\.\d+)?|[a-z][a-z0-9_]*)\s*\}\}/gi,
    (_, key, op, rhs) => `{{${key}}} ${op} ${/^\d/.test(rhs) ? rhs : `{{${rhs}}}`}`,
  );
}

export function extractTokens(expr: string): { fields: string[]; variables: string[] } {
  const variables = Array.from(expr.matchAll(/\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g)).map((m) => m[1]);
  const noVars = expr.replace(/\{\{[a-zA-Z0-9_]+\}\}/g, "");
  const words = Array.from(noVars.matchAll(/\b([a-zA-Z_][a-zA-Z0-9_]*)\b/g)).map((m) => m[1]);
  const fields = words.filter((w) => isNaN(Number(w)));
  return { fields: Array.from(new Set(fields)), variables: Array.from(new Set(variables)) };
}

/**
 * Resolves a condition value that may be a variable expression.
 * Returns the original string if it isn't an expression or the variable is unknown.
 */
export function resolveExpression(
  expr: string,
  variables: PropertyVariable[],
  value_kind: LandlordField["value_kind"],
): string {
  const m = expr.trim().match(EXPR_RE);
  if (!m) return expr;
  const [, key, op, offsetStr, offsetKey] = m;
  const variable = variables.find((v) => v.id === key);
  if (!variable) return expr;
  if (!op) return variable.value;
  let offsetNum: number;
  if (offsetKey !== undefined) {
    const offsetVar = variables.find((v) => v.id === offsetKey);
    if (!offsetVar) return variable.value;
    offsetNum = parseFloat(offsetVar.value);
    if (isNaN(offsetNum)) return variable.value;
  } else {
    offsetNum = parseFloat(offsetStr);
  }
  if (value_kind === "date") {
    const ts = Date.parse(variable.value);
    if (isNaN(ts)) return variable.value;
    // multiplication doesn't make sense for dates, so fallback or ignore
    if (op === "*") return variable.value;
    return new Date(ts + (op === "+" ? 1 : -1) * offsetNum * 86_400_000).toISOString().slice(0, 10);
  }
  if (value_kind === "number") {
    const num = Number(variable.value);
    if (isNaN(num)) return variable.value;
    if (op === "*") return String(num * offsetNum);
    return String(op === "+" ? num + offsetNum : num - offsetNum);
  }
  return variable.value;
}

export function evaluateExpression(
  expr: string,
  fields: LandlordField[],
  answers: Record<string, string>,
  variables: PropertyVariable[],
  value_kind: LandlordField["value_kind"]
): string | undefined {
  if (fields.some((f) => f.id === expr)) {
    return answers[expr];
  }

  const exactVarMatch = expr.trim().match(/^\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}$/);
  if (exactVarMatch) {
    const v = variables.find((v) => v.id === exactVarMatch[1]);
    return v ? v.value : undefined;
  }

  if (value_kind === "number") {
    let evalStr = expr;
    const tokens = extractTokens(expr);
    for (const v of tokens.variables) {
      const vari = variables.find((x) => x.id === v);
      const val = vari ? Number(vari.value) || 0 : 0;
      evalStr = evalStr.replace(new RegExp(`\\{\\{${v}\\}\\}`, "g"), String(val));
    }
    for (const f of tokens.fields) {
      const val = Number(answers[f]) || 0;
      evalStr = evalStr.replace(new RegExp(`\\b${f}\\b`, "g"), String(val));
    }

    if (!/^[0-9+\-*/().\s]+$/.test(evalStr)) {
      return resolveExpression(expr, variables, value_kind);
    }

    try {
      const result = new Function(`return ${evalStr}`)();
      return String(result);
    } catch {
      return resolveExpression(expr, variables, value_kind);
    }
  }

  return resolveExpression(expr, variables, value_kind);
}

/**
 * Evaluates a single rule. Returns true if the condition MATCHES (the branch fires).
 * An answer or target that can't be parsed never matches — e.g. a move-in date of "ASAP"
 * must not trigger a Reject rule. Same convention as an unanswered field.
 */
function satisfies(
  actual: string,
  operator: string,
  target: string,
  value_kind: LandlordField["value_kind"],
): boolean {
  if (value_kind === "number") {
    const a = Number(actual);
    const t = Number(target);
    if (isNaN(a) || isNaN(t)) return false;
    switch (operator) {
      case "==": return a === t;
      case "!=": return a !== t;
      case ">":  return a > t;
      case ">=": return a >= t;
      case "<":  return a < t;
      case "<=": return a <= t;
    }
  }

  if (value_kind === "date") {
    const a = Date.parse(actual);
    const t = Date.parse(target);
    if (isNaN(a) || isNaN(t)) return false;
    switch (operator) {
      case "==": return a === t;
      case "!=": return a !== t;
      case ">":  return a > t;
      case ">=": return a >= t;
      case "<":  return a < t;
      case "<=": return a <= t;
    }
  }

  if (value_kind === "boolean") {
    const match = actual.toLowerCase() === target.toLowerCase();
    return operator === "!=" ? !match : match;
  }

  // text / enum — case-insensitive
  switch (operator) {
    case "==": return actual.toLowerCase() === target.toLowerCase();
    case "!=": return actual.toLowerCase() !== target.toLowerCase();
  }

  return false; // unknown operator for this kind — never match
}



export function isConditionValid(
  condition: { fieldId: string; operator: string; value: string },
  fields: LandlordField[],
  variables: PropertyVariable[] = [],
): boolean {
  const lhsTokens = extractTokens(condition.fieldId);
  const rhsTokens = extractTokens(condition.value);

  const referencedFields = [...lhsTokens.fields, ...rhsTokens.fields];
  const referencedVars = [...lhsTokens.variables, ...rhsTokens.variables];

  let kind: LandlordField["value_kind"] | null = null;
  for (const f of referencedFields) {
    const field = fields.find((x) => x.id === f);
    if (!field) return false;
    if (!kind) kind = field.value_kind;
    else if (kind !== field.value_kind) return false;
  }

  for (const v of referencedVars) {
    const variable = variables.find((x) => x.id === v);
    if (!variable) return false;
    if (kind && variable.value_kind !== kind) return false;
  }

  return true;
}

export function evalBranchCondition(
  condition: { fieldId: string; operator: string; value: string },
  fields: LandlordField[],
  answers: Record<string, string>,
  variables: PropertyVariable[] = [],
): boolean {
  condition = { ...condition, value: canonicalExpr(condition.value) };
  const lhsTokens = extractTokens(condition.fieldId);
  const rhsTokens = extractTokens(condition.value);
  const allFieldIds = [...lhsTokens.fields, ...rhsTokens.fields];

  let value_kind: LandlordField["value_kind"] = "text";
  for (const fid of allFieldIds) {
    const f = fields.find((x) => x.id === fid);
    if (f) {
      value_kind = f.value_kind;
      break;
    }
  }

  // If LHS is just a simple field and it's unanswered, default to failing early like we used to.
  // But if it's a math expression, we evaluate it with 0s.
  if (lhsTokens.fields.length === 1 && lhsTokens.variables.length === 0 && condition.fieldId === lhsTokens.fields[0]) {
    if (answers[condition.fieldId] === undefined) return false;
  }

  const actual = evaluateExpression(condition.fieldId, fields, answers, variables, value_kind);
  const resolvedValue = evaluateExpression(condition.value, fields, answers, variables, value_kind);

  if (actual === undefined || resolvedValue === undefined) return false;

  return satisfies(actual, condition.operator, resolvedValue, value_kind);
}

