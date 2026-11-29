// bob#478 stage 1: the broker's import boundaries, read from the source files
// under src/ (tests import these modules on purpose):
//
//   - `authorizeAndDispatch` (google-broker/dispatch.ts) may be imported only by
//     the broker core (google-broker/core.ts) and the setup-only module
//     (google-broker/setup.ts, stage 2);
//   - the MIME decoder (google-broker/decoder.ts) may be imported only inside
//     src/shell/google-broker/.
// The scanner is checked on synthetic sources first, so a boundary that cannot
// fire does not pass as one that holds.

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dir, "../..");
const SRC = join(ROOT, "src");
const BROKER = "src/shell/google-broker";
const DISPATCH = `${BROKER}/dispatch.ts`;
const DECODER = `${BROKER}/decoder.ts`;
const DISPATCH_IMPORTERS = new Set([`${BROKER}/core.ts`, `${BROKER}/setup.ts`]);

// The specifiers Bun's parser reports: static imports, export-from, side-effect
// imports, and import() or require() of a literal. Type-only imports are erased
// and not reported. A leading `#!` line is blanked, as the parser refuses it.
const PARSERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  js: new Bun.Transpiler({ loader: "js" }),
};
function specifiers(file: string, source: string): string[] {
  const parser = /\.[mc]?js$/.test(file) ? PARSERS.js : PARSERS.ts;
  return parser.scanImports(source.replace(/^#![^\n]*/, "")).map((i) => i.path);
}

/** The module paths (repo-relative, .ts) a source's relative specifiers name. */
function importedModules(file: string, source: string): string[] {
  return specifiers(file, source)
    .filter((spec) => spec.startsWith("./") || spec.startsWith("../"))
    .map((spec) =>
      relative(ROOT, resolve(dirname(join(ROOT, file)), spec).replace(/\.js$/, ".ts")),
    );
}

// An import() or require() whose argument is not one string literal or a static
// template literal is refused: its target cannot be read from the source.
const DYNAMIC_CALL = /\b(?:import|require)\s*\(/g;
const LITERAL_ARGUMENT = /\s*(?:"[^"\n]*"|'[^'\n]*'|`[^`$]*`)\s*[,)]/y;
// The only specifiers the scan accepts: a relative path, a node builtin, or a
// package in package.json's dependencies, none with `?`, `#` or `\`. Any other
// (`file:`, an absolute path, a URL) is refused.
const PACKAGES = new Set(
  Object.keys(
    (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies,
  ),
);
function checkable(spec: string): boolean {
  if (/[?#\\]/.test(spec)) return false;
  if (spec.startsWith("./") || spec.startsWith("../")) return true;
  if (builtinModules.includes(spec.replace(/^node:/, ""))) return true;
  const parts = spec.split("/");
  return PACKAGES.has(spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string));
}
function hasUncheckableSpecifier(file: string, source: string): boolean {
  return specifiers(file, source).some((spec) => !checkable(spec));
}
function hasComputedImport(source: string): boolean {
  for (const call of source.matchAll(DYNAMIC_CALL)) {
    LITERAL_ARGUMENT.lastIndex = (call.index ?? 0) + call[0].length;
    if (!LITERAL_ARGUMENT.test(source)) return true;
  }
  return false;
}

/** The source with its comments removed; string and template literals are kept. */
function withoutComments(source: string): string {
  let out = "";
  let quote: string | undefined;
  let i = 0;
  while (i < source.length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (quote !== undefined) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = undefined;
      i += 1;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      i += 1;
      continue;
    }
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** The source files that import `target` (or name `identifier`) outside `allowed`. */
function boundaryViolations(
  files: ReadonlyArray<{ file: string; source: string }>,
  target: string,
  identifier: string,
  allowed: (file: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const { file, source } of files) {
    if (file === target || allowed(file)) continue;
    const code = withoutComments(source);
    if (importedModules(file, source).includes(target)) out.push(`${file} imports ${target}`);
    else if (hasComputedImport(code))
      out.push(`${file} has an import() or require() with a computed argument`);
    else if (hasUncheckableSpecifier(file, source))
      out.push(`${file} has a module specifier the scan cannot check`);
    else if (new RegExp(`\\b${identifier}\\b`).test(code)) out.push(`${file} names ${identifier}`);
  }
  return out;
}

function sourceTree(): Array<{ file: string; source: string }> {
  const files = readdirSync(SRC, { recursive: true }) as string[];
  return files
    .filter((f) => /\.(ts|mts|cts|js|mjs)$/.test(f))
    .map((f) => {
      const file = relative(ROOT, join(SRC, f));
      return { file, source: readFileSync(join(SRC, f), "utf8") };
    });
}

const inBroker = (file: string) => file.startsWith(`${BROKER}/`);

describe("bob#478 — the boundary scanner fires", () => {
  const synthetic = (source: string) => [{ file: "src/shell/session.ts", source }];
  it("finds static, type-free, re-export, side-effect, dynamic and require forms", () => {
    for (const source of [
      'import { authorizeAndDispatch } from "./google-broker/dispatch.js";',
      'import * as d from "./google-broker/dispatch.js";',
      'export { authorizeAndDispatch as a } from "./google-broker/dispatch.js";',
      'export * from "./google-broker/dispatch.js";',
      'import "./google-broker/dispatch.js";',
      'const d = await import("./google-broker/dispatch.js");',
      'const d = require("./google-broker/dispatch.js");',
      "import {\n  x,\n} from './google-broker/dispatch.js';",
      "const f = mod.authorizeAndDispatch;",
      'const url = "https://example.test"; const f = mod.authorizeAndDispatch;',
      'const f = mod["authorizeAndDispatch"];',
      "const d = await import(`./google-broker/dispatch.js`);",
      "import * as d /* it's the transport */ from './google-broker/dispatch.js';",
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).not.toEqual([]);
    }
  });
  it("refuses an import() or require() whose argument is computed, naming the file", () => {
    for (const source of [
      'const d = await import("./google-broker/" + "dispatch.js");',
      'const d = require("./google-broker/" + "dispatch.js");',
      `const d = await import(\`./google-broker/\${name}\`);`,
      `const d = require(\`./google-broker/\${name}\`);`,
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts has an import() or require() with a computed argument"]);
    }
  });
  it("refuses a specifier with a query or fragment, naming the file", () => {
    for (const source of [
      'import * as d from "./google-broker/dispatch.js?x";',
      'import * as d from "./google-broker/dispatch.js#x";',
      'import { "serviceFor" as s } from "./google-broker/dispatch.js?x";',
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts has a module specifier the scan cannot check"]);
    }
  });
  it("finds a string-named re-export of the module", () => {
    const source = 'export * as "x" from "./google-broker/dispatch.js";';
    expect(
      boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
    ).toEqual(["src/shell/session.ts imports src/shell/google-broker/dispatch.ts"]);
  });
  it("refuses a file: URL or an absolute path to the module, naming the file", () => {
    const absolute = join(ROOT, BROKER, "dispatch.js");
    for (const source of [
      `import * as d from "${pathToFileURL(absolute).href}";`,
      `import * as d from "${absolute}";`,
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts has a module specifier the scan cannot check"]);
    }
  });
  it("passes a source that does not reach the module, a comment that names it included", () => {
    for (const source of [
      'import { admittedDispatch } from "./google-broker/core.js";',
      'import { admittedDispatch } from "./google-broker/core.js";\n// authorizeAndDispatch is the internal step\n/* see authorizeAndDispatch */',
      'import { admittedDispatch } from "./google-broker/core.js";\n// import "./google-broker/dispatch.js";',
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual([]);
    }
  });
  it("reads the real tree (the broker modules are in it)", () => {
    const files = sourceTree().map((f) => f.file);
    expect(files).toContain(DISPATCH);
    expect(files).toContain(DECODER);
    expect(
      importedModules(`${BROKER}/core.ts`, readFileSync(join(ROOT, BROKER, "core.ts"), "utf8")),
    ).toContain(DISPATCH);
  });
});

describe("bob#478 — import boundaries", () => {
  it("importing authorizeAndDispatch from a source file under src/ other than the broker core and the setup-only module fails", () => {
    expect(
      boundaryViolations(sourceTree(), DISPATCH, "authorizeAndDispatch", (f) =>
        DISPATCH_IMPORTERS.has(f),
      ),
    ).toEqual([]);
  });

  it("importing the decoder from a source file under src/ outside the broker fails", () => {
    expect(boundaryViolations(sourceTree(), DECODER, "decodeMessagePayload", inBroker)).toEqual([]);
  });

  it("the package export map reaches no shell module", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      exports: Record<string, string>;
    };
    for (const target of Object.values(pkg.exports)) expect(target).not.toContain("/shell/");
  });
});
