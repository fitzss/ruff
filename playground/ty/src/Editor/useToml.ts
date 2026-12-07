import { releaseProxy, type Remote, wrap } from "comlink";
import { editor, languages, Range, type Uri } from "monaco-editor";
import { useEffect, useState } from "react";
import { Severity } from "ty_wasm";
import tySchema from "../../../../ty.schema.json";
import type { Diagnostic } from "./Diagnostics";
import type { TomlWorker } from "./toml.worker";
import Worker from "./toml.worker?worker";

// Load the parser on first selection and keep it across tab switches. The
// model is disposed on rename, removal or reset, even if the tab is hidden.
const clients = new WeakMap<editor.ITextModel, Promise<Remote<TomlWorker>>>();

function serviceFor(model: editor.ITextModel) {
  let ready = clients.get(model);
  if (!ready) {
    const worker = new Worker();
    const service = wrap<TomlWorker>(worker);
    ready = service.configure(tySchema).then(() => service);
    clients.set(model, ready);
    model.onWillDispose(() => {
      service[releaseProxy]();
      worker.terminate();
      clients.delete(model);
    });
  }
  return ready;
}

interface Result {
  model: editor.ITextModel;
  version: number;
  diagnostics: Diagnostic[];
  error: string | null;
}

export function useToml(uri: Uri | null) {
  const model = uri && editor.getModel(uri);
  const [result, setResult] = useState<Result | null>(null);
  useEffect(() => {
    if (!model) return;
    const ready = serviceFor(model);
    let disposed = false;
    const isCurrent = (version: number) =>
      !disposed && !model.isDisposed() && model.getVersionId() === version;

    const provider = languages.registerCompletionItemProvider(
      { language: "toml", scheme: "file", pattern: "**/ty.toml" },
      {
        triggerCharacters: ["[", ".", "=", '"', "'", " "],
        async provideCompletionItems(current, position, _context, token) {
          if (current !== model) return;
          const version = model.getVersionId();
          const stale = () =>
            token.isCancellationRequested || !isCurrent(version);
          const service = await ready;
          if (stale()) return;
          const items = await service.complete(
            model.getValue(),
            model.getOffsetAt(position),
          );
          if (stale()) return;
          return {
            suggestions: items.map(
              ({ label, insertText, range, documentation, isValue }) => ({
                label,
                insertText,
                filterText: insertText,
                range: Range.fromPositions(
                  model.getPositionAt(range.start),
                  model.getPositionAt(range.end),
                ),
                kind: isValue
                  ? languages.CompletionItemKind.Value
                  : languages.CompletionItemKind.Property,
                documentation: documentation
                  ? { value: documentation }
                  : undefined,
              }),
            ),
          };
        },
      },
    );

    const position = (offset: number) => {
      const { lineNumber, column } = model.getPositionAt(offset);
      return { line: lineNumber, column };
    };

    const validate = async () => {
      const version = model.getVersionId();
      try {
        const service = await ready;
        if (!isCurrent(version)) return;
        const problems = await service.validate(model.getValue());
        if (!isCurrent(version)) return;
        const diagnostics = problems.map(({ message, range }) => ({
          id: "ty.toml",
          message,
          range: { start: position(range.start), end: position(range.end) },
          textRange: range,
          severity: Severity.Error,
          tags: [],
          annotations: [],
          subDiagnostics: [],
          raw: null,
        }));
        setResult({ model, version, diagnostics, error: null });
      } catch (error) {
        if (isCurrent(version)) {
          setResult({ model, version, diagnostics: [], error: String(error) });
        }
      }
    };
    void validate();
    let timer: ReturnType<typeof setTimeout>;
    const changed = model.onDidChangeContent(() => {
      clearTimeout(timer);
      timer = setTimeout(validate, 100);
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      provider.dispose();
      changed.dispose();
    };
  }, [model]);

  return model &&
    result?.model === model &&
    result.version === model.getVersionId()
    ? result
    : null;
}
