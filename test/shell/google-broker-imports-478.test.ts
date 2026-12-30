// bob#478 stage 1: a test-time source scan of src/, a review guard and not a
// runtime boundary (tests import these modules on purpose). It reads direct
// import syntax: import declarations, export-from, and direct import() and
// require() calls. It resolves each relative specifier with Bun's resolver,
// refuses a specifier containing `?`, `#`, `\` or `%` and a direct import() or
// require() whose argument is not a string literal in the transpiled source (a
// literal concatenation folds to one; text inside a string, template or regex
// literal is not a call), and flags that syntax when:
//
//   - a source file other than the broker core (google-broker/core.ts) and the
//     setup-only module (google-broker/setup.ts, stage 2) reaches
//     `authorizeAndDispatch` (google-broker/dispatch.ts);
//   - a source file outside src/shell/google-broker/ reaches the MIME decoder
//     (google-broker/decoder.ts);
//   - (stage 2) a source file outside src/shell/google-broker/ and the one CLI
//     glue module (src/shell/google-command.ts) reaches a credential module
//     (keychain.ts, credentials.ts, transport.ts, revoke.ts) or a setup module
//     (oauth.ts, setup.ts, receipts.ts), and a source file other than
//     src/cli.ts reaches the CLI glue module.
// Indirect loading, such as an aliased `require` or `createRequire`, is outside
// the scan.
// The scanner is checked on synthetic sources first, so a boundary that cannot
// fire does not pass as one that holds.

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = resolve(import.meta.dir, "../..");
const SRC = join(ROOT, "src");
const BROKER = "src/shell/google-broker";
const DISPATCH = `${BROKER}/dispatch.ts`;
const DECODER = `${BROKER}/decoder.ts`;
const DISPATCH_IMPORTERS = new Set([`${BROKER}/core.ts`, `${BROKER}/setup.ts`]);
const GLUE = "src/shell/google-command.ts";
// Each stage-2 credential module and an identifier it exports.
const CREDENTIAL_MODULES: ReadonlyArray<readonly [string, string]> = [
  [`${BROKER}/keychain.ts`, "SecurityKeychain"],
  [`${BROKER}/credentials.ts`, "accessTokenFor"],
  [`${BROKER}/transport.ts`, "sendToGoogle"],
  [`${BROKER}/revoke.ts`, "revokeGoogleGrant"],
  [`${BROKER}/oauth.ts`, "listenForCallback"],
  [`${BROKER}/setup.ts`, "runGoogleSetup"],
  [`${BROKER}/sign-in.ts`, "runGoogleSignIn"],
  [`${BROKER}/receipts.ts`, "trailReceiptStore"],
];

// The scan reads each file through Bun's transpiler: a real lexer removes
// ordinary comments (a legal `/*! ... */` comment is kept), regex literals
// are kept, and literal string concatenations are folded. A leading `#!`
// line is blanked, as the parser refuses it.
const PARSERS = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  js: new Bun.Transpiler({ loader: "js" }),
};
const parserFor = (file: string) => (/\.[mc]?js$/.test(file) ? PARSERS.js : PARSERS.ts);
const withoutShebang = (source: string) => source.replace(/^#![^\n]*/, "");
function transpiled(file: string, source: string): string {
  return parserFor(file).transformSync(withoutShebang(source));
}

// The specifiers Bun's parser reports in the source and in its transpiled form:
// static imports, export-from, side-effect imports, and import() or require()
// of a literal. Type-only imports are erased and not reported.
function specifiers(file: string, source: string): string[] {
  return [withoutShebang(source), transpiled(file, source)].flatMap((text) =>
    parserFor(file)
      .scanImports(text)
      .map((i) => i.path),
  );
}

// A relative specifier is resolved by Bun's resolver from the importing file's
// directory and compared as a canonical path.
const ROOT_REAL = realpathSync(ROOT);
const isRelative = (spec: string) => spec.startsWith("./") || spec.startsWith("../");
function resolved(file: string, spec: string): string | undefined {
  try {
    return relative(ROOT_REAL, realpathSync(Bun.resolveSync(spec, dirname(join(ROOT, file)))));
  } catch {
    return undefined;
  }
}

/** The modules (repo-relative) a source's relative specifiers resolve to. */
function importedModules(file: string, source: string): string[] {
  return specifiers(file, source)
    .filter(isRelative)
    .flatMap((spec) => resolved(file, spec) ?? []);
}

// The only specifiers the scan accepts: a relative path that resolves, a node
// builtin, or a package in package.json's dependencies, none with `?`, `#`, `\`
// or `%`. Any other (`file:`, an absolute path, a URL) is refused.
const PACKAGES = new Set(
  Object.keys(
    (
      JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
        dependencies: Record<string, string>;
      }
    ).dependencies,
  ),
);
function checkable(file: string, spec: string): boolean {
  if (/[?#%\\]/.test(spec)) return false;
  if (isRelative(spec)) return resolved(file, spec) !== undefined;
  if (builtinModules.includes(spec.replace(/^node:/, ""))) return true;
  const parts = spec.split("/");
  return PACKAGES.has(spec.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] as string));
}
function hasUncheckableSpecifier(file: string, source: string): boolean {
  return specifiers(file, source).some((spec) => !checkable(file, spec));
}

// In the transpiled source, an import() or require() whose argument is not one
// string literal is refused: its target cannot be read from the source.
const DYNAMIC_CALL = /\b(?:import|require)\s*\(/g;
const LITERAL_ARGUMENT = /\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*[,)]/y;
// Whether a match at `at` is in code: the probe inserts `\\` there and
// transpiles. A parse that succeeds counts as not code; a parse that fails,
// for any reason, counts as code.
function inCode(code: string, at: number): boolean {
  try {
    PARSERS.js.transformSync(`${code.slice(0, at)}\\\\${code.slice(at)}`);
    return false;
  } catch {
    return true;
  }
}
function hasComputedImport(code: string): boolean {
  for (const call of code.matchAll(DYNAMIC_CALL)) {
    const at = call.index ?? 0;
    if (!inCode(code, at)) continue;
    LITERAL_ARGUMENT.lastIndex = at + call[0].length;
    if (!LITERAL_ARGUMENT.test(code)) return true;
  }
  return false;
}

/**
 * The source files outside `allowed` whose direct import syntax reaches
 * `target`, or that name `identifier`.
 */
function boundaryViolations(
  files: ReadonlyArray<{ file: string; source: string }>,
  target: string,
  identifier: string,
  allowed: (file: string) => boolean,
): string[] {
  const out: string[] = [];
  for (const { file, source } of files) {
    if (file === target || allowed(file)) continue;
    const code = transpiled(file, source);
    if (hasUncheckableSpecifier(file, source))
      out.push(`${file} has a module specifier the scan cannot check`);
    else if (importedModules(file, source).includes(target)) out.push(`${file} imports ${target}`);
    else if (hasComputedImport(code))
      out.push(`${file} has an import() or require() with a computed argument`);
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
  it("refuses an import() or require() whose transpiled argument is not a string literal, naming the file", () => {
    for (const source of [
      'const d = await import("./google-broker/" + name);',
      'const d = require("./google-broker/" + name);',
      `const d = await import(\`./google-broker/\${name}\`);`,
      `const d = require(\`./google-broker/\${name}\`);`,
      'const re = /[//]/; const d = require("./google-broker/" + name);',
      // A conditional argument, which Bun's transpiler splits into two calls.
      'const d = import("x\\")\')" === target ? "" : target);',
      // An escaped quote the transpiled literal keeps (it holds all three quote kinds).
      'const d = import("a\\"),\'`" + target);',
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts has an import() or require() with a computed argument"]);
    }
  });
  it("refuses a specifier with a query, a fragment, a backslash or a percent escape, naming the file", () => {
    for (const source of [
      'import * as d from "./google-broker/dispatch.js?x";',
      'import * as d from "./google-broker/dispatch.js#x";',
      'import { "serviceFor" as s } from "./google-broker/dispatch.js?x";',
      'import * as y from "yaml/util?x";',
      'import * as y from "yaml/util#x";',
      'import * as d from "./google-broker\\\\dispatch.js";',
      'import * as d from "./google-broker/dispatch%2Ejs";',
      'import * as d from "./google-broker/dispatch%2ejs";',
      'import * as y from "yaml/util%2Ejs";',
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts has a module specifier the scan cannot check"]);
    }
  });
  it("passes import() and require() text inside a string, template or regex literal, and finds a call inside a template expression", () => {
    for (const source of [
      'const s = "require(name)";',
      "const s = 'import(name)';",
      `const s = \`require(\${name})\`;`,
      "const re = /require(\\w+)/;",
      "const re = /import(x)/u;",
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual([]);
    }
    const call = `const s = \`\${require(name)}\`;`;
    expect(
      boundaryViolations(synthetic(call), DISPATCH, "authorizeAndDispatch", () => false),
    ).toEqual(["src/shell/session.ts has an import() or require() with a computed argument"]);
  });
  it("reads an escaped quote inside a literal argument as part of the literal", () => {
    const file = "src/shell/session.ts";
    for (const source of [
      'const d = import("./a\\"b.js");',
      'const d = import("./a\\"b\'`.js");',
    ]) {
      expect(hasComputedImport(transpiled(file, source)), source).toBe(false);
    }
  });
  it("resolves each relative specifier: an extensionless one and a folded literal concatenation are found", () => {
    for (const source of [
      'const d = require("./google-broker/dispatch");',
      'import * as d from "./google-broker/dispatch";',
      'const re = /[//]/; const d = require("./google-broker/" + "dispatch.js");',
    ]) {
      expect(
        boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
        source,
      ).toEqual(["src/shell/session.ts imports src/shell/google-broker/dispatch.ts"]);
    }
  });
  it("finds a string-named re-export of the module", () => {
    const source = 'export * as "x" from "./google-broker/dispatch.js";';
    expect(
      boundaryViolations(synthetic(source), DISPATCH, "authorizeAndDispatch", () => false),
    ).toEqual(["src/shell/session.ts imports src/shell/google-broker/dispatch.ts"]);
  });
  it("refuses a file: URL, an absolute path, or a relative path that does not resolve, naming the file", () => {
    const absolute = join(ROOT, BROKER, "dispatch.js");
    for (const source of [
      `import * as d from "${pathToFileURL(absolute).href}";`,
      `import * as d from "${absolute}";`,
      'import * as d from "./google-broker/not-a-module.js";',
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
  it("the scan of src/ finds no importer of authorizeAndDispatch but the broker core and the setup-only module", () => {
    expect(
      boundaryViolations(sourceTree(), DISPATCH, "authorizeAndDispatch", (f) =>
        DISPATCH_IMPORTERS.has(f),
      ),
    ).toEqual([]);
  });

  it("the scan of src/ finds no importer of the decoder outside the broker", () => {
    expect(boundaryViolations(sourceTree(), DECODER, "decodeMessagePayload", inBroker)).toEqual([]);
  });

  it.each(CREDENTIAL_MODULES)(
    "the scan of src/ finds no importer of %s outside the broker and the CLI glue module",
    (target, identifier) => {
      expect(
        boundaryViolations(sourceTree(), target, identifier, (f) => inBroker(f) || f === GLUE),
      ).toEqual([]);
    },
  );

  it("the scan of src/ finds no importer of the CLI glue module but src/cli.ts", () => {
    expect(
      boundaryViolations(sourceTree(), GLUE, "runGoogleCommand", (f) => f === "src/cli.ts"),
    ).toEqual([]);
  });

  it("the credential modules and the glue are in the scanned tree, with the edges the scan reads", () => {
    const files = sourceTree().map((f) => f.file);
    for (const [target] of CREDENTIAL_MODULES) expect(files).toContain(target);
    expect(importedModules(GLUE, readFileSync(join(ROOT, GLUE), "utf8"))).toContain(
      `${BROKER}/revoke.ts`,
    );
    expect(importedModules("src/cli.ts", readFileSync(join(ROOT, "src/cli.ts"), "utf8"))).toContain(
      GLUE,
    );
  });

  it("no source file outside the broker names a function that hands out the token of a policy file", () => {
    const names: ReadonlyArray<readonly [string, RegExp]> = [
      ["readGoogleGrant", /\breadGoogleGrant\b/],
      ["salvageRefreshToken", /\bsalvageRefreshToken\b/],
      ["fileTokens", /\bfileTokens\b/],
    ];
    const files = sourceTree();
    const naming = files.filter(({ file, source }) => {
      const code = transpiled(file, source);
      return names.some(([, pattern]) => pattern.test(code));
    });
    expect(naming.filter(({ file }) => !inBroker(file)).map(({ file }) => file)).toEqual([]);
    expect(naming.length).toBeGreaterThanOrEqual(3);
  });

  it("the package export map reaches no shell module", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      exports: Record<string, string>;
    };
    for (const target of Object.values(pkg.exports)) expect(target).not.toContain("/shell/");
  });
});
