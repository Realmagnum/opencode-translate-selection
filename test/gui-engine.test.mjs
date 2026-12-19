import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

function loadCjs(relPath) {
  const code = fs.readFileSync(path.resolve(relPath), "utf8");
  const mod = { exports: {} };
  vm.runInNewContext(code, { module: mod, exports: mod.exports });
  return mod.exports;
}

const eng = loadCjs("gui/engine.js");

test("gui/engine.js detects complex text and shields/unshields tokens", () => {
  assert.equal(eng.isComplexFormattedText("hello world"), false);
  assert.equal(eng.isComplexFormattedText("1. First step\n2. Second step"), true);
  assert.equal(eng.isComplexFormattedText("Run `npm test` now"), true);

  const sh = eng.shieldTokens("Use `foo()` and https://example.com here");
  assert.equal(sh.tokens.length, 2);
  assert.equal(eng.unshieldTokens(sh.shielded, sh.tokens), "Use `foo()` and https://example.com here");
});

test("gui/engine.js extracts composer selection, normalizes targets, and parses responses", () => {
  assert.equal(eng.extractComposerSelection("hello world", { start: 6, stop: 11 }), "world");
  assert.equal(eng.extractComposerSelection("hello world", { start: 11, stop: 6 }), "world");
  assert.equal(eng.extractComposerSelection("hello world", { start: 3, stop: 3 }), "");

  assert.deepEqual(JSON.parse(JSON.stringify(eng.normalizeTargets(" ru , en, ru "))), ["ru", "en"]);
  assert.deepEqual(JSON.parse(JSON.stringify(eng.truncateText("abcdef", 4))), { text: "abcd", truncated: true });

  const g = eng.parseGoogleResponse([[["Привет", "Hello"]], null, "en"], "gtx");
  assert.deepEqual(JSON.parse(JSON.stringify(g)), { text: "Привет", detected: "en", engineUsed: "gtx" });
});

test("gui/plugin.toml and locales satisfy Psychoscript contract", () => {
  const toml = fs.readFileSync(path.resolve("gui/plugin.toml"), "utf8");
  assert.match(toml, /contract\s*=\s*"1\.22"/);
  assert.match(toml, /"network"/);
  assert.match(toml, /"clipboard-read"/);
  assert.match(toml, /"server-write"/);
  assert.match(toml, /"windows"/);

  const en = JSON.parse(fs.readFileSync(path.resolve("gui/locales/en.json"), "utf8"));
  const ru = JSON.parse(fs.readFileSync(path.resolve("gui/locales/ru.json"), "utf8"));
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ru).sort());

  for (const file of ["gui/init.js", "gui/engine.js"]) {
    const src = fs.readFileSync(path.resolve(file), "utf8");
    assert.ok(Buffer.byteLength(src, "utf8") < 2 * 1024 * 1024);
    assert.doesNotMatch(src, /@opencode\/plugin\/gui|MutationObserver|document\.|export default|import\s+/);
  }
});
