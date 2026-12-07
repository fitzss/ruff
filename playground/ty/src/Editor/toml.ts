import init, { parse, type Problem } from "toml_wasm";
import {
  getLanguageService,
  type JSONSchema,
} from "vscode-json-languageservice";
import { TextDocument } from "vscode-languageserver-textdocument";

const service = getLanguageService({});

export async function configure(schema: JSONSchema) {
  service.configure({
    validate: true,
    schemas: [
      { uri: "inmemory://ty/ty.schema.json", fileMatch: ["ty.json"], schema },
    ],
  });
  await init();
}

function document(text: string) {
  const { json, spans, errors } = parse(text);
  const doc = TextDocument.create("inmemory://ty/ty.json", "json", 1, json);
  return { doc, ast: service.parseJSONDocument(doc), spans, errors };
}

export async function validate(text: string): Promise<Problem[]> {
  const { doc, ast, spans, errors } = document(text);
  const problems = errors.map(({ message, range }) => {
    // A missing value has an empty span after the '='. Underline the
    // preceding token instead of the first word on the following line.
    if (range.start === range.end) {
      const end = text.slice(0, range.start).trimEnd().length;
      range = { start: Math.max(0, end - 1), end };
    }
    return { message, range };
  });

  const diagnostics = await service.doValidation(doc, ast);
  if (!diagnostics.length) return problems;

  const sourceRanges = new Map(spans);
  for (const diagnostic of diagnostics) {
    const range = sourceRanges.get(doc.offsetAt(diagnostic.range.start));
    // A value synthesized by the recovering parser already has a syntax error.
    if (
      range &&
      range.start !== range.end &&
      !errors.some(
        (error) =>
          error.range.start >= range.start && error.range.start <= range.end,
      )
    ) {
      const { message } = diagnostic;
      problems.push({
        range,
        message: typeof message === "string" ? message : message.value,
      });
    }
  }
  return problems;
}

// The parser can recover from an unfinished assignment, but there is no
// key in the resulting table yet. Put one in a private copy at the cursor
// so the schema service can resolve e.g. [overrides.rules] to a JSON path.
function completionTarget(text: string, offset: number) {
  const before = text.slice(0, offset);
  const line = before.slice(before.lastIndexOf("\n") + 1);
  const value = /=[ \t]*("(?:[^"\\]|\\.)*|'[^']*|[\w.+-]*)$/.exec(line);
  const header = value ? undefined : /^[ \t]*(\[\[?)/.exec(line)?.[1];
  const key = /(?:^|[[{., \t])("[^"]*|'[^']*|[\w-]*)$/.exec(line);
  const prefix = value?.[1] ?? key?.[1] ?? "";
  const start = offset - prefix.length;

  // Read from the start of the token so completing just before an opening
  // quote replaces the old value, including both quotes.
  const gap = value
    ? (/^[ \t]+(?=["'\w.+-])/.exec(text.slice(start))?.[0] ?? "")
    : "";
  const tail = text.slice(start + gap.length);
  const quoted = /^(?:"(?:[^"\\\r\n]|\\.)*"?|'[^'\r\n]*'?)/.exec(tail)?.[0];
  const word = (value ? /^[\w.+-]*/ : /^[\w-]*/).exec(tail)?.[0];
  const end = start + gap.length + (quoted ?? word ?? "").length;
  const rest = text.slice(end);
  const brackets = /^\]{0,2}(?=[ \t]*(?:#|[\r\n]|$))/.exec(rest)?.[0];
  const closing =
    header && brackets != null
      ? "]".repeat(header.length).slice(brackets.length)
      : "";
  const assignment =
    !header && !value && !/^[ \t]*[=.]/.test(rest) ? " = true" : "";
  const marker = "__ty_cursor__";
  const token = value ? JSON.stringify(marker) : marker;
  return {
    text: text.slice(0, start) + token + closing + assignment + rest,
    marker,
    header,
    closing,
    gap,
    quote: quoted?.[0] ?? "",
    isValue: !!value,
    range: { start, end },
  };
}

function isTable(schema: JSONSchema | boolean, array: boolean): boolean {
  if (typeof schema === "boolean") return false;
  if (schema.anyOf) return schema.anyOf.some((s) => isTable(s, array));
  if (!array) return schema.type === "object";
  return (
    schema.type === "array" &&
    schema.items != null &&
    !Array.isArray(schema.items) &&
    isTable(schema.items, false)
  );
}

export async function complete(text: string, offset: number) {
  const target = completionTarget(text, offset);
  const { doc, ast, spans } = document(target.text);
  const { header, isValue, range, quote } = target;
  const marker = JSON.stringify(target.marker);
  const token = spans.find(
    ([index, span]) =>
      span.start === range.start && doc.getText().startsWith(marker, index),
  );
  // The cursor was in a comment or part of a longer string.
  if (!token) return [];

  const [index] = token;
  function insertText(label: string) {
    if (!isValue) return quote + label + quote + target.closing;
    const value =
      quote === "'" && !label.includes("'")
        ? label.replaceAll('"', "'")
        : label;
    return target.gap + value;
  }

  if (header) {
    const owner = ast.getNodeFromOffset(index + 1)?.parent?.parent;
    const matches = await service.getMatchingSchemas(doc, ast);
    const properties = matches.find(
      (m) => m.node === owner && m.schema.properties,
    )?.schema.properties;
    const array = header === "[[";
    return Object.entries(properties ?? {})
      .filter(
        ([key, schema]) =>
          isTable(schema, array) &&
          (array ||
            owner?.type !== "object" ||
            !owner.properties.some((p) => p.keyNode.value === key)),
      )
      .map(([label, schema]) => ({
        label,
        range,
        isValue,
        insertText: insertText(label),
        documentation:
          typeof schema === "object" ? schema.description : undefined,
      }));
  }

  const result = await service.doComplete(doc, doc.positionAt(index + 1), ast);
  return (
    (result?.items ?? [])
      // JSON null and JSON object snippets don't have a TOML spelling.
      .filter(({ label }) => !isValue || /^(?:"[^"]*"|true|false)$/.test(label))
      .map(({ label, documentation }) => ({
        label,
        range,
        isValue,
        insertText: insertText(label),
        documentation:
          typeof documentation === "string"
            ? documentation
            : documentation?.value,
      }))
  );
}
