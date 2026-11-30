import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import ts from "typescript";
const root = path.resolve(import.meta.dirname, "../..");
const require = createRequire(import.meta.url);
export function loader(overrides = {}) {
  const cache = new Map();
  return function load(file) {
    file = path.resolve(root, file);
    if (cache.has(file)) return cache.get(file).exports;
    const m = { exports: {} };
    cache.set(file, m);
    const source = ts.transpileModule(readFileSync(file, "utf8"), {
      fileName: file,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    }).outputText;
    new Function("require", "module", "exports", source)(
      (id) => {
        if (id in overrides) return overrides[id];
        if (id.endsWith(".css")) return {};
        if (id.startsWith(".") || id.startsWith("@/")) {
          const target = id.startsWith("@/")
            ? path.resolve(root, "src", id.slice(2))
            : path.resolve(path.dirname(file), id);
          return load(
            existsSync(target + ".tsx") ? target + ".tsx" : target + ".ts",
          );
        }
        return require(id);
      },
      m,
      m.exports,
    );
    return m.exports;
  };
}
