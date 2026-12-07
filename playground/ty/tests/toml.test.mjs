import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { initSync } from "toml_wasm";
import schema from "../../../ty.schema.json" with { type: "json" };
import { complete, configure, validate } from "../src/Editor/toml.ts";

// Node can't fetch a file: URL. Use the same wasm-pack output as the worker.
initSync({
  module: readFileSync(
    new URL("../toml_wasm/toml_wasm_bg.wasm", import.meta.url),
  ),
});
await configure(schema);

async function accept(sample, label) {
  const text = sample.replace("|", "");
  const items = await complete(text, sample.indexOf("|"));
  const item = items.find((item) => item.label === label);
  assert.ok(item, `Missing ${label} in ${sample}`);
  return (
    text.slice(0, item.range.start) +
    item.insertText +
    text.slice(item.range.end)
  );
}

async function markedText(text) {
  return (await validate(text)).map(({ range }) =>
    text.slice(range.start, range.end),
  );
}

test("a missing value doesn't prevent completion or validation in the next table", async () => {
  const prefix = "[environment]\npython-version =\n[rules]\n";
  assert.equal(
    await accept(prefix + "invalid-arg|", "invalid-argument-type"),
    prefix + "invalid-argument-type",
  );
  assert.deepEqual(await markedText(prefix + 'invalid-argument-type = "wat"'), [
    "=",
    '"wat"',
  ]);
  const fixed = await accept(prefix + 'invalid-argument-type = "w|"', '"warn"');
  assert.deepEqual(await markedText(fixed), ["="]);
  assert.deepEqual(
    await markedText(fixed.replace("version =", 'version = "3.14"')),
    [],
  );
});

test("completion edits only the relevant TOML token", async () => {
  assert.equal(await accept("[env|]", "environment"), "[environment]");
  assert.equal(await accept("[[over|", "overrides"), "[[overrides]]");
  assert.equal(await accept("[[over|]", "overrides"), "[[overrides]]");
  assert.equal(
    await accept("environment.pyth|", "python-version"),
    "environment.python-version",
  );
  assert.equal(
    await accept("environment.python-version = '3.1|' # keep", '"3.14"'),
    "environment.python-version = '3.14' # keep",
  );
  assert.equal(
    await accept("[analysis]\nstrict-equality-semantics = f|", "false"),
    "[analysis]\nstrict-equality-semantics = false",
  );
  assert.equal(
    await accept("environment.python-version = |'3.12' # keep", '"3.14"'),
    "environment.python-version = '3.14' # keep",
  );
  assert.equal(
    await accept("environment.python-version =| '3.12' # keep", '"3.14"'),
    "environment.python-version = '3.14' # keep",
  );
  assert.equal(
    await accept("[rules]\n'invalid-arg|' = 'error'", "invalid-argument-type"),
    "[rules]\n'invalid-argument-type' = 'error'",
  );
  assert.deepEqual(await complete("# comment", 9), []);
});

test("table headers distinguish arrays of tables and resolve nested rules", async () => {
  assert.deepEqual(
    (await complete("[[", 2)).map(({ label }) => label),
    ["overrides"],
  );
  const prefix = "[[overrides]]\ninclude = ['*.py']\n";
  assert.equal(
    await accept(prefix + "[overrides.ru|]", "rules"),
    prefix + "[overrides.rules]",
  );
  assert.deepEqual(
    await markedText(prefix + '[overrides.rules]\nall = "bad"'),
    ['"bad"'],
  );
});

test("diagnostics retain their original UTF-16 ranges in arrays, inline tables and dotted keys", async () => {
  assert.deepEqual(
    await markedText('# 🐍\r\n[src]\r\ninclude = ["📦", false,]'),
    ["false"],
  );
  assert.deepEqual(
    await markedText('environment = { python-version = "3.99" }'),
    ['"3.99"'],
  );
  assert.deepEqual(await markedText('environment.pythn-version = "3.13"'), [
    "pythn-version",
  ]);
  assert.deepEqual(await markedText('[rules]\nall = "error"\nall = "ignore"'), [
    "all",
  ]);
});

test("TOML values with no JSON equivalent don't pass as optional settings", async () => {
  assert.deepEqual(
    await markedText("[analysis]\nstrict-equality-semantics = nan"),
    ["nan"],
  );
  assert.deepEqual(await markedText("[environment]\npython = 2025-12-31"), [
    "2025-12-31",
  ]);
});
