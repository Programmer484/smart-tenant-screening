"use strict";
var __spreadArray = (this && this.__spreadArray) || function (to, from, pack) {
    if (pack || arguments.length === 2) for (var i = 0, l = from.length, ar; i < l; i++) {
        if (ar || !(i in from)) {
            if (!ar) ar = Array.prototype.slice.call(from, 0, i);
            ar[i] = from[i];
        }
    }
    return to.concat(ar || Array.prototype.slice.call(from));
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isValidExtraction = isValidExtraction;
exports.walkTree = walkTree;
exports.interpolateVars = interpolateVars;
exports.buildSystemPrompt = buildSystemPrompt;
var rule_engine_1 = require("@/lib/rule-engine");
function isValidExtraction(value, kind, options) {
    switch (kind) {
        case "number": return !isNaN(Number(value));
        case "boolean": return ["true", "false"].includes(value.toLowerCase());
        case "date": return !isNaN(Date.parse(value));
        case "enum": return (options !== null && options !== void 0 ? options : []).some(function (o) { return o.toLowerCase() === value.toLowerCase(); });
        case "text": return true;
        default: return true;
    }
}
function walkTree(qs, fields, answers, variables, completedQIds) {
    var _a;
    if (variables === void 0) { variables = []; }
    if (completedQIds === void 0) { completedQIds = new Set(); }
    var sorted = __spreadArray([], qs, true).sort(function (a, b) { return a.sort_order - b.sort_order; });
    for (var _i = 0, sorted_1 = sorted; _i < sorted_1.length; _i++) {
        var q = sorted_1[_i];
        var matchingBranch = q.branches.find(function (b) {
            return (0, rule_engine_1.evalBranchCondition)(b.condition, fields, answers, variables);
        });
        var outcome = (_a = matchingBranch === null || matchingBranch === void 0 ? void 0 : matchingBranch.outcome) !== null && _a !== void 0 ? _a : "continue";
        if (outcome === "reject")
            return { nextQuestion: null, branchOutcome: "reject", triggerBranch: matchingBranch };
        if (outcome === "followups" && (matchingBranch === null || matchingBranch === void 0 ? void 0 : matchingBranch.subQuestions.length)) {
            var sub = walkTree(matchingBranch.subQuestions, fields, answers, variables, completedQIds);
            if (sub.nextQuestion || sub.branchOutcome)
                return sub;
        }
        // Recapture questions are treated as unanswered until explicitly completed,
        // even if their fields were filled by an earlier question.
        var allFilled = (q.recapture && !completedQIds.has(q.id))
            ? false
            : q.fieldIds.every(function (fid) { return answers[fid] !== undefined; });
        if (!allFilled) {
            return { nextQuestion: q, branchOutcome: null };
        }
    }
    return { nextQuestion: null, branchOutcome: null };
}
function interpolateVars(text, variables) {
    if (!variables.length)
        return text;
    return text.replace(/\{\{([^}]+)\}\}/g, function (_, expr) {
        var m = expr.trim().match(/^([a-z][a-z0-9_]*)(?:\s*([+\-*])\s*(\d+(?:\.\d+)?))?$/);
        if (!m)
            return "{{".concat(expr, "}}");
        var key = m[1], op = m[2], offsetStr = m[3];
        var v = variables.find(function (x) { return x.id === key; });
        if (!v)
            return "{{".concat(expr, "}}");
        if (!op)
            return v.value;
        var offsetNum = parseFloat(offsetStr);
        if (v.value_kind === "date") {
            var ts = Date.parse(v.value);
            if (isNaN(ts))
                return v.value;
            if (op === "*")
                return v.value;
            var d = new Date(ts + (op === "+" ? 1 : -1) * offsetNum * 86400000);
            return d.toISOString().slice(0, 10);
        }
        if (v.value_kind === "number") {
            var num = Number(v.value);
            if (isNaN(num))
                return v.value;
            if (op === "*")
                return String(num * offsetNum);
            return String(op === "+" ? num + offsetNum : num - offsetNum);
        }
        return v.value;
    });
}
function buildSystemPrompt(title, description, fields, questions, answers, ai, variables, overrideBranchOutcome) {
    var _a;
    if (variables === void 0) { variables = []; }
    var walked = walkTree(questions, fields, answers, variables);
    var nextQuestion = walked.nextQuestion;
    var branchOutcome = overrideBranchOutcome !== undefined ? overrideBranchOutcome : walked.branchOutcome;
    var fieldSchemaBlock = fields.length > 0
        ? fields
            .map(function (f) {
            var _a;
            var line = "  - ".concat(f.id, ": ").concat(f.value_kind);
            if (f.label)
                line += " (\"".concat(f.label, "\")");
            if ((_a = f.options) === null || _a === void 0 ? void 0 : _a.length)
                line += ", options: [".concat(f.options.join(", "), "]");
            var val = answers[f.id];
            line += val !== undefined ? " = \"".concat(val, "\" \u2705") : " = ? \u274C";
            return line;
        })
            .join("\n")
        : "  None defined.";
    var answeredFields = fields.filter(function (f) { return answers[f.id] !== undefined; });
    var questionsBlock = questions.length > 0
        ? __spreadArray([], questions, true).sort(function (a, b) { return a.sort_order - b.sort_order; })
            .map(function (q, i) {
            var allFilled = q.fieldIds.every(function (fid) { return answers[fid] !== undefined; });
            var status = allFilled ? "✅ done" : "❌ pending";
            return "  ".concat(i + 1, ". \"").concat(interpolateVars(q.text, variables), "\" \u2192 fields: [").concat(q.fieldIds.join(", "), "] ").concat(status);
        })
            .join("\n")
        : "  None defined.";
    var groundingInstruction = "Only answer property questions using the property description above. If the information is not there, say you don't have that detail and suggest contacting the landlord, then redirect the applicant back to the screening questions. Never invent details.";
    var nextInstruction;
    if (nextQuestion) {
        var missingFieldIds = nextQuestion.fieldIds.filter(function (fid) { return answers[fid] === undefined; });
        var partiallyAnswered = nextQuestion.fieldIds.some(function (fid) { return answers[fid] !== undefined; });
        if (partiallyAnswered && missingFieldIds.length > 0) {
            var missingList = missingFieldIds
                .map(function (fid) {
                var f = fields.find(function (x) { return x.id === fid; });
                return f ? "\"".concat(f.label || f.id, "\" (").concat(f.id, ", type: ").concat(f.value_kind, ")") : fid;
            })
                .join(", ");
            nextInstruction = "FOLLOW-UP REQUIRED: The applicant's previous answer didn't cover all fields. Ask a follow-up to collect these missing fields: ".concat(missingList, ". Be conversational \u2014 don't just list the fields, ask naturally.");
        }
        else {
            var fieldDetails = missingFieldIds
                .map(function (fid) {
                var f = fields.find(function (x) { return x.id === fid; });
                return f ? "".concat(f.id, " (").concat(f.value_kind, ")") : fid;
            })
                .join(", ");
            nextInstruction = "NEXT QUESTION: Ask exactly this: \"".concat(interpolateVars(nextQuestion.text, variables), "\". This question collects fields: [").concat(fieldDetails, "].");
        }
    }
    else if (branchOutcome === "reject") {
        nextInstruction = "Do not ask any more questions. A rejection message will follow in your instructions below.";
    }
    else {
        nextInstruction =
            "All screening questions have been collected. Do not ask any more questions. Thank the applicant and let them know their application is complete and will be reviewed.";
    }
    var prompt = "You are a rental screening assistant for \"".concat(title, "\".\n\nPROPERTY:\n").concat(description, "\n\nFIELD SCHEMA (data to collect):\n").concat(fieldSchemaBlock, "\n\nINTERVIEW QUESTIONS (ask in this order):\n").concat(questionsBlock, "\n\nSTATUS: ").concat(answeredFields.length, "/").concat(fields.length, " fields collected.");
    if (ai.style) {
        prompt += "\n\nSTYLE (follow these instructions closely):\n".concat(ai.style);
    }
    if ((_a = ai.examples) === null || _a === void 0 ? void 0 : _a.length) {
        var pairs = ai.examples
            .filter(function (e) { return e.user.trim() && e.assistant.trim(); })
            .map(function (e) { return "Tenant: \"".concat(e.user, "\"\nYou: \"").concat(e.assistant, "\""); })
            .join("\n\n");
        if (pairs) {
            prompt += "\n\nEXAMPLES (match this tone and style):\n".concat(pairs);
        }
    }
    prompt += "\n\nINSTRUCTIONS:\n- ".concat(groundingInstruction, "\n- Extract screening values from each message into the FIELD SCHEMA. Values: plain strings, numbers like \"3500\", booleans as \"true\"/\"false\".\n- ").concat(nextInstruction, "\n- NEVER invent new fields or ask about topics not in the FIELD SCHEMA.\n- NEVER deviate from the INTERVIEW QUESTIONS order, EXCEPT to follow up on missing fields from a previous question.");
    if (ai.style) {
        prompt += "\n- CRITICAL STYLE ENFORCEMENT: You must adopt the following persona/style explicitly: \"".concat(ai.style.trim(), "\". Tone, formatting, and especially length constraints must be followed strictly on every single message.");
    }
    return prompt;
}
