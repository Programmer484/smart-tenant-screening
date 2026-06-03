"use strict";
var __extends = (this && this.__extends) || (function () {
    var extendStatics = function (d, b) {
        extendStatics = Object.setPrototypeOf ||
            ({ __proto__: [] } instanceof Array && function (d, b) { d.__proto__ = b; }) ||
            function (d, b) { for (var p in b) if (Object.prototype.hasOwnProperty.call(b, p)) d[p] = b[p]; };
        return extendStatics(d, b);
    };
    return function (d, b) {
        if (typeof b !== "function" && b !== null)
            throw new TypeError("Class extends value " + String(b) + " is not a constructor or null");
        extendStatics(d, b);
        function __() { this.constructor = d; }
        d.prototype = b === null ? Object.create(b) : (__.prototype = b.prototype, new __());
    };
})();
var __assign = (this && this.__assign) || function () {
    __assign = Object.assign || function(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
            s = arguments[i];
            for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p))
                t[p] = s[p];
        }
        return t;
    };
    return __assign.apply(this, arguments);
};
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
var __generator = (this && this.__generator) || function (thisArg, body) {
    var _ = { label: 0, sent: function() { if (t[0] & 1) throw t[1]; return t[1]; }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
    return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() { return this; }), g;
    function verb(n) { return function (v) { return step([n, v]); }; }
    function step(op) {
        if (f) throw new TypeError("Generator is already executing.");
        while (g && (g = 0, op[0] && (_ = 0)), _) try {
            if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
            if (y = 0, t) op = [op[0] & 2, t.value];
            switch (op[0]) {
                case 0: case 1: t = op; break;
                case 4: _.label++; return { value: op[1], done: false };
                case 5: _.label++; y = op[1]; op = [0]; continue;
                case 7: op = _.ops.pop(); _.trys.pop(); continue;
                default:
                    if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) { _ = 0; continue; }
                    if (op[0] === 3 && (!t || (op[1] > t[0] && op[1] < t[3]))) { _.label = op[1]; break; }
                    if (op[0] === 6 && _.label < t[1]) { _.label = t[1]; t = op; break; }
                    if (t && _.label < t[2]) { _.label = t[2]; _.ops.push(op); break; }
                    if (t[2]) _.ops.pop();
                    _.trys.pop(); continue;
            }
            op = body.call(thisArg, _);
        } catch (e) { op = [6, e]; y = 0; } finally { f = t = 0; }
        if (op[0] & 5) throw op[1]; return { value: op[0] ? op[1] : void 0, done: true };
    }
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.ClaudeApiError = exports.SONNET_MODEL = exports.HAIKU_MODEL = exports.MODEL = exports.ANTHROPIC_VERSION = void 0;
exports.callClaude = callClaude;
exports.extractText = extractText;
exports.stripCodeFences = stripCodeFences;
exports.ANTHROPIC_VERSION = "2023-06-01";
exports.MODEL = "claude-opus-4-8";
exports.HAIKU_MODEL = "claude-haiku-4-5";
exports.SONNET_MODEL = "claude-sonnet-4-6";
function callClaude(apiKey, opts) {
    return __awaiter(this, void 0, void 0, function () {
        var MAX_RETRIES, INITIAL_DELAY_MS, _loop_1, attempt, state_1;
        var _a, _b, _c;
        return __generator(this, function (_d) {
            switch (_d.label) {
                case 0:
                    MAX_RETRIES = 3;
                    INITIAL_DELAY_MS = 1000;
                    _loop_1 = function (attempt) {
                        var res, isRetryable, delay_1, text, errorMsg, parsed, _e;
                        return __generator(this, function (_f) {
                            switch (_f.label) {
                                case 0: return [4 /*yield*/, fetch("https://api.anthropic.com/v1/messages", {
                                        method: "POST",
                                        headers: {
                                            "x-api-key": apiKey,
                                            "anthropic-version": exports.ANTHROPIC_VERSION,
                                            "content-type": "application/json",
                                        },
                                        body: JSON.stringify(__assign(__assign({ model: (_a = opts.model) !== null && _a !== void 0 ? _a : exports.MODEL, max_tokens: (_b = opts.max_tokens) !== null && _b !== void 0 ? _b : 1024, system: opts.system, messages: opts.messages }, (opts.tools && { tools: opts.tools })), (opts.tool_choice && { tool_choice: opts.tool_choice }))),
                                    })];
                                case 1:
                                    res = _f.sent();
                                    if (!!res.ok) return [3 /*break*/, 5];
                                    isRetryable = [429, 500, 502, 503, 504, 529].includes(res.status);
                                    if (!(isRetryable && attempt < MAX_RETRIES)) return [3 /*break*/, 3];
                                    delay_1 = INITIAL_DELAY_MS * Math.pow(2, attempt);
                                    console.warn("[Anthropic] HTTP ".concat(res.status, " error. Retrying in ").concat(delay_1, "ms..."));
                                    return [4 /*yield*/, new Promise(function (resolve) { return setTimeout(resolve, delay_1); })];
                                case 2:
                                    _f.sent();
                                    return [2 /*return*/, "continue"];
                                case 3: return [4 /*yield*/, res.text()];
                                case 4:
                                    text = _f.sent();
                                    errorMsg = text || res.statusText;
                                    try {
                                        parsed = JSON.parse(text);
                                        if ((_c = parsed === null || parsed === void 0 ? void 0 : parsed.error) === null || _c === void 0 ? void 0 : _c.message) {
                                            errorMsg = "Anthropic Error: ".concat(parsed.error.message);
                                        }
                                    }
                                    catch (_g) {
                                        // ignore JSON parse errors
                                    }
                                    throw new ClaudeApiError(errorMsg, res.status);
                                case 5:
                                    _e = {};
                                    return [4 /*yield*/, res.json()];
                                case 6: return [2 /*return*/, (_e.value = (_f.sent()), _e)];
                            }
                        });
                    };
                    attempt = 0;
                    _d.label = 1;
                case 1:
                    if (!(attempt <= MAX_RETRIES)) return [3 /*break*/, 4];
                    return [5 /*yield**/, _loop_1(attempt)];
                case 2:
                    state_1 = _d.sent();
                    if (typeof state_1 === "object")
                        return [2 /*return*/, state_1.value];
                    _d.label = 3;
                case 3:
                    attempt++;
                    return [3 /*break*/, 1];
                case 4: throw new Error("Unreachable");
            }
        });
    });
}
var ClaudeApiError = /** @class */ (function (_super) {
    __extends(ClaudeApiError, _super);
    function ClaudeApiError(message, status) {
        var _this = _super.call(this, message) || this;
        _this.name = "ClaudeApiError";
        _this.status = status >= 500 ? 502 : status;
        return _this;
    }
    return ClaudeApiError;
}(Error));
exports.ClaudeApiError = ClaudeApiError;
/** Extract text from Claude response blocks */
function extractText(response) {
    var _a, _b;
    return ((_b = (_a = response.content) === null || _a === void 0 ? void 0 : _a.filter(function (b) { return b.type === "text"; }).map(function (b) { return b.text; }).join("").trim()) !== null && _b !== void 0 ? _b : "");
}
/** Strip markdown code fences that Claude sometimes adds despite instructions */
function stripCodeFences(raw) {
    return raw
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/, "")
        .trim();
}
