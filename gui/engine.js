"use strict";

var DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  engineMode: "auto",
  displayMode: "window",
  targets: "ru, en",
  llmTimeoutMs: 5000,
  maxChars: 2000,
  dropSourceLang: true,
});

/** @type {Record<string, string>} */
var LANGUAGE_NAMES = {
  ru: "Russian",
  en: "English",
  de: "German",
  fr: "French",
  es: "Spanish",
  zh: "Chinese",
  ja: "Japanese",
  it: "Italian",
  pt: "Portuguese",
  ko: "Korean",
  ar: "Arabic",
  hi: "Hindi",
  tr: "Turkish",
  uk: "Ukrainian",
  pl: "Polish",
};

var SHIELD_RE = /(`{1,3}[^`]+`{1,3}|\b[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z0-9_.]+\([^)]*\)|\b(?:https?|ftp):\/\/[^\s/$.?#].[^\s]*)/g;

/**
 * @param {Record<string, any> | null | undefined} raw
 */
function normalizeSettings(raw) {
  var s = raw && typeof raw === "object" ? raw : {};
  var mode = s.engineMode === "fast" || s.engineMode === "llm" ? s.engineMode : "auto";
  var disp = s.displayMode === "panel" || s.displayMode === "dialog" ? s.displayMode : "window";
  var timeout = typeof s.llmTimeoutMs === "number" && isFinite(s.llmTimeoutMs) ? Math.max(1000, Math.min(30000, Math.round(s.llmTimeoutMs))) : DEFAULT_SETTINGS.llmTimeoutMs;
  var maxChars = typeof s.maxChars === "number" && isFinite(s.maxChars) ? Math.max(100, Math.min(10000, Math.round(s.maxChars))) : DEFAULT_SETTINGS.maxChars;
  return {
    enabled: s.enabled !== false,
    engineMode: mode,
    displayMode: disp,
    targets: typeof s.targets === "string" && s.targets.trim() ? s.targets : DEFAULT_SETTINGS.targets,
    llmTimeoutMs: timeout,
    maxChars: maxChars,
    dropSourceLang: s.dropSourceLang !== false,
  };
}

/**
 * @param {string} targetsStr
 * @returns {string[]}
 */
function normalizeTargets(targetsStr) {
  var parts = String(targetsStr || "").split(",");
  /** @type {string[]} */
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var t = parts[i].trim();
    if (t && out.indexOf(t) < 0) out.push(t);
  }
  return out.length > 0 ? out : ["ru", "en"];
}

/**
 * @param {string} raw
 * @param {number} maxChars
 * @returns {{ text: string, truncated: boolean }}
 */
function truncateText(raw, maxChars) {
  var clean = String(raw || "").replace(/\r/g, "").trim();
  if (!clean) return { text: "", truncated: false };
  if (clean.length <= maxChars) return { text: clean, truncated: false };
  return { text: clean.slice(0, maxChars), truncated: true };
}

/**
 * @param {string} raw
 * @returns {boolean}
 */
function isComplexFormattedText(raw) {
  if (!raw) return false;
  var trimmed = raw.trim();
  if (
    trimmed.length < 40 &&
    trimmed.indexOf("\n") < 0 &&
    trimmed.indexOf("`") < 0 &&
    trimmed.indexOf("{") < 0 &&
    trimmed.indexOf("(") < 0
  ) {
    return false;
  }
  var lines = trimmed.split("\n").map(function (l) { return l.trim(); }).filter(Boolean);
  if (lines.length >= 2) {
    if (lines.some(function (l) { return /^([•\-*+]|\d+[.)]|\d+-\d+)\s/.test(l); })) return true;
    if (lines.some(function (l) { return /^#{1,6}\s/.test(l); })) return true;
    if (lines.some(function (l) { return /^>\s?/.test(l); })) return true;
  }
  if (/`{1,3}[^`]+`{1,3}/.test(trimmed)) return true;
  if (/\b[a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*\(/.test(trimmed)) return true;
  if (/\{[\s\S]*:[ \t]*[\s\S]*\}/.test(trimmed)) return true;
  if (lines.length >= 3) return true;
  return false;
}

/**
 * @param {string} text
 * @returns {{ shielded: string, tokens: string[] }}
 */
function shieldTokens(text) {
  /** @type {string[]} */
  var tokens = [];
  var shielded = String(text || "").replace(SHIELD_RE, function (match) {
    var idx = tokens.length;
    tokens.push(match);
    return "\u27E6" + idx + "\u27E7";
  });
  return { shielded: shielded, tokens: tokens };
}

/**
 * @param {string} text
 * @param {readonly string[]} tokens
 * @returns {string}
 */
function unshieldTokens(text, tokens) {
  if (!tokens || tokens.length === 0) return text;
  var out = String(text || "");
  for (var i = 0; i < tokens.length; i++) {
    var re = new RegExp("\u27E6\\s*" + i + "\\s*\u27E7", "g");
    out = out.replace(re, tokens[i]);
  }
  return out;
}

/**
 * @param {string} text
 * @returns {string}
 */
function detectScriptLanguage(text) {
  if (/[\u4e00-\u9fff\u3400-\u4dbf]/.test(text)) return "zh";
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\uac00-\ud7af]/.test(text)) return "ko";
  if (/[а-яё]/i.test(text)) return "ru";
  return "en";
}

/**
 * @param {string} code
 * @returns {string}
 */
function targetLangName(code) {
  var norm = String(code || "").toLowerCase().trim().split("-")[0] || "";
  return LANGUAGE_NAMES[norm] || String(code || "").toUpperCase();
}

/**
 * @param {string} text
 * @param {string} targetLang
 * @returns {string}
 */
function buildLlmPrompt(text, targetLang) {
  var lang = targetLangName(targetLang);
  return (
    "Translate the following text to " + lang + ".\n" +
    "Strict requirements:\n" +
    "1. Preserve all structural formatting exactly: bullet lists (\u2022, -, *), numbered steps, indentations, line breaks, and Markdown.\n" +
    "2. DO NOT translate, change, or rename code, function calls, parameters, variable names, URLs, or technical identifiers.\n" +
    "3. Return ONLY the translated content. No explanations, no introductory text, no conversational phrases.\n\n" +
    "Text to translate:\n" + text
  );
}

/**
 * @param {string} output
 * @param {string} originalText
 * @returns {string}
 */
function cleanLlmOutput(output, originalText) {
  var text = String(output || "").trim();
  if (originalText.trim().indexOf("```") !== 0 && text.indexOf("```") === 0 && text.slice(-3) === "```") {
    text = text.replace(/^```[a-zA-Z]*\r?\n?/, "").replace(/\r?\n?```$/, "").trim();
  }
  text = text.replace(/^(?:Here is the translation|Вот перевод|Translation|Перевод):\s*\r?\n?/i, "").trim();
  return text;
}

/**
 * @param {string} text
 * @returns {string}
 */
function unescapeHtml(text) {
  return String(text || "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * @param {any} body
 * @param {string} clientName
 * @returns {{ text: string, detected: string, engineUsed: string }}
 */
function parseGoogleResponse(body, clientName) {
  var chunks = Array.isArray(body) ? body[0] : undefined;
  if (!Array.isArray(chunks)) throw new Error("unexpected response shape");
  var translated = chunks
    .map(function (c) { return Array.isArray(c) && typeof c[0] === "string" ? c[0] : ""; })
    .join("")
    .trim();
  if (!translated) throw new Error("empty translation");
  var detected = Array.isArray(body) && typeof body[2] === "string" ? body[2] : "";
  return { text: translated, detected: detected, engineUsed: clientName };
}

/**
 * @param {any} body
 * @param {string} originalText
 * @returns {{ text: string, detected: string, engineUsed: string }}
 */
function parseMyMemoryResponse(body, originalText) {
  var translated = body && body.responseData && body.responseData.translatedText;
  if (typeof translated !== "string" || !translated.trim()) {
    throw new Error((body && body.responseDetails) || "MyMemory returned empty result");
  }
  var detected =
    body && Array.isArray(body.matches) && body.matches[0] && typeof body.matches[0]["source-language"] === "string"
      ? body.matches[0]["source-language"]
      : detectScriptLanguage(originalText);
  return { text: unescapeHtml(translated.trim()), detected: detected, engineUsed: "mymemory" };
}

/**
 * @param {readonly string[]} targets
 * @param {string} detected
 * @param {boolean} dropSourceLang
 * @returns {string[]}
 */
function selectActiveTargets(targets, detected, dropSourceLang) {
  if (!dropSourceLang || !detected) return targets.slice();
  var src = detected.toLowerCase().split("-")[0];
  var filtered = targets.filter(function (t) { return t.toLowerCase().split("-")[0] !== src; });
  return filtered.length > 0 ? filtered : targets.slice();
}

/**
 * @param {string} text
 * @param {{ start?: number, stop?: number } | null | undefined} sel
 * @returns {string}
 */
function extractComposerSelection(text, sel) {
  if (typeof text !== "string" || !text || !sel) return "";
  var a = typeof sel.start === "number" ? sel.start : 0;
  var f = typeof sel.stop === "number" ? sel.stop : 0;
  if (a === f) return "";
  var start = Math.max(0, Math.min(a, f));
  var stop = Math.min(text.length, Math.max(a, f));
  return text.slice(start, stop).trim();
}

/**
 * @param {number} [limit]
 */
function createCache(limit) {
  var cap = typeof limit === "number" && limit > 0 ? limit : 500;
  var map = new Map();
  return {
    get: function (/** @type {string} */ k) { return map.get(k); },
    set: function (/** @type {string} */ k, /** @type {any} */ v) {
      map.set(k, v);
      if (map.size > cap) {
        var first = map.keys().next();
        if (!first.done) map.delete(first.value);
      }
    },
  };
}

module.exports = {
  DEFAULT_SETTINGS: DEFAULT_SETTINGS,
  normalizeSettings: normalizeSettings,
  normalizeTargets: normalizeTargets,
  truncateText: truncateText,
  isComplexFormattedText: isComplexFormattedText,
  shieldTokens: shieldTokens,
  unshieldTokens: unshieldTokens,
  detectScriptLanguage: detectScriptLanguage,
  targetLangName: targetLangName,
  buildLlmPrompt: buildLlmPrompt,
  cleanLlmOutput: cleanLlmOutput,
  unescapeHtml: unescapeHtml,
  parseGoogleResponse: parseGoogleResponse,
  parseMyMemoryResponse: parseMyMemoryResponse,
  selectActiveTargets: selectActiveTargets,
  extractComposerSelection: extractComposerSelection,
  createCache: createCache,
};
