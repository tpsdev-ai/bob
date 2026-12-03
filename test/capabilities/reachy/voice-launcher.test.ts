// bob#356 V2b slice 1a: the voice-launcher, the microphone grant holder.
//
// The launcher's embedded Info.plist, its entitlement and its compiled-in
// install paths are checked on every platform. On macOS the build script runs
// for real (clang, ad-hoc codesign with the hardened runtime), the built binary
// is run with refused argv (it spawns nothing on a refusal), and the argv
// validator is driven through a harness compiled from the same source, so the
// accepted command is proven without starting a sidecar.

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DARWIN = process.platform === "darwin";
const DIR = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice"));
const SOURCE = join(DIR, "voice-launcher.c");
const INFO = join(DIR, "voice-launcher-Info.plist");
const ENTITLEMENTS = join(DIR, "voice-launcher.entitlements");
const BUILD = join(DIR, "build-voice-launcher.sh");
const LAUNCH = join(DIR, "launch.py");
const IDENTIFIER = /^IDENTIFIER=(\S+)$/m.exec(readFileSync(BUILD, "utf8"))?.[1];
const REFUSED = "voice-launcher: VOICE_LAUNCHER_ARGV_REFUSED\n";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-launcher-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function plist(path: string): Record<string, unknown> {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      "import json,plistlib,sys; print(json.dumps(plistlib.load(open(sys.argv[1],'rb'))))",
      path,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe("bob#356 V2b 1a — the launcher's identity and grant surface", () => {
  it("embeds an Info.plist with NSMicrophoneUsageDescription and the fixed identifier", () => {
    const info = plist(INFO);
    expect(typeof info.NSMicrophoneUsageDescription).toBe("string");
    expect((info.NSMicrophoneUsageDescription as string).trim()).not.toBe("");
    expect(IDENTIFIER).toBe("dev.tps.reachy-voice.launcher");
    expect(info.CFBundleIdentifier).toBe(IDENTIFIER);
  });

  it("is entitled to audio input and nothing else", () => {
    expect(plist(ENTITLEMENTS)).toEqual({ "com.apple.security.device.audio-input": true });
  });

  it("compiles in the install paths launch.py derives", () => {
    const c = readFileSync(SOURCE, "utf8");
    const py = readFileSync(LAUNCH, "utf8");
    for (const [cName, pyName] of [
      ["INSTALL", "INSTALL"],
      ["PIPER", "PIPER_DIR"],
      ["STATE", "STATE"],
    ]) {
      const inC = new RegExp(`^#define ${cName} "([^"]+)"$`, "m").exec(c)?.[1];
      const inPy = new RegExp(`^${pyName} = "([^"]+)"$`, "m").exec(py)?.[1];
      expect(inC, cName).toBeDefined();
      expect(inC, cName).toBe(inPy);
    }
  });
});

// ─── macOS: the real build and the real binary ──────────────────────────────

let built: { path: string; stdout: string; stderr: string; status: number | null } | undefined;
function build() {
  if (!built) {
    const path = join(scratch, "voice-launcher");
    const result = spawnSync(BUILD, [path], { encoding: "utf8" });
    built = { path, stdout: result.stdout, stderr: result.stderr, status: result.status };
  }
  return built;
}

// launch.py's own chain (ProgramArguments[1:]) at the real install paths, with
// a placeholder model hash: the command the launcher must accept.
function derivedChain(): string[] {
  const code = `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
launch.file_sha256 = lambda path: "0123456789abcdef" * 4
print(json.dumps(launch.launch_spec()["ProgramArguments"]))
`;
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", code, LAUNCH], {
    encoding: "utf8",
    env: { DEVELOPER_DIR: "/Library/Developer/CommandLineTools" },
  });
  expect(result.status, result.stderr).toBe(0);
  const args = JSON.parse(result.stdout) as string[];
  expect(args[0]).toBe("/usr/local/libexec/bob/voice-launcher");
  return args.slice(1);
}

let harnessPath: string | undefined;
// The validator, compiled from the same source with its main renamed: prints
// the refusal code, or ACCEPTED, for argv[2..] run as uid argv[1].
function validate(uid: number, args: string[]): string {
  if (!harnessPath) {
    const dir = join(scratch, "harness");
    mkdirSync(dir);
    const source = join(dir, "harness.c");
    writeFileSync(
      source,
      `#define main voice_launcher_main
#include ${JSON.stringify(SOURCE)}
#undef main
#include <stdlib.h>
int main(int argc, char **argv) {
    uid_t uid = (uid_t)strtoul(argv[1], NULL, 10);
    const char *refused = refusal(argc - 2, argv + 2, uid, uid);
    puts(refused ? refused : "ACCEPTED");
    return 0;
}
`,
    );
    harnessPath = join(dir, "harness");
    const cc = spawnSync(
      "/usr/bin/xcrun",
      ["clang", "-std=c11", "-Wall", "-Wextra", "-Werror", "-o", harnessPath, source],
      { encoding: "utf8" },
    );
    expect(cc.status, cc.stderr).toBe(0);
  }
  const result = spawnSync(harnessPath, [`${uid}`, ...args], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the build script", () => {
  it("builds an ad-hoc, hardened-runtime launcher and prints its identifier, cdhash and sha256", () => {
    const { path, stdout, status, stderr } = build();
    expect(status, stderr).toBe(0);
    const out = Object.fromEntries(
      stdout
        .trim()
        .split("\n")
        .map((line) => line.split("=", 2)),
    );
    expect(Object.keys(out)).toEqual(["identifier", "cdhash", "sha256"]);
    expect(out.identifier).toBe(IDENTIFIER);
    expect(out.cdhash).toMatch(/^[0-9a-f]{40}$/);
    expect(out.sha256).toBe(createHash("sha256").update(readFileSync(path)).digest("hex"));
    const signed = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", path], {
      encoding: "utf8",
    }).stderr;
    expect(signed).toContain(`Identifier=${IDENTIFIER}`);
    expect(signed).toMatch(/^CodeDirectory .*flags=0x10002\(adhoc,runtime\)/m);
    expect(signed).toContain(`CDHash=${out.cdhash}`);
    expect(signed).toContain("Signature=adhoc");
  });

  it("refuses a plist without NSMicrophoneUsageDescription and writes no launcher", () => {
    const copy = join(scratch, "no-usage");
    mkdirSync(copy);
    for (const file of [BUILD, SOURCE, INFO, ENTITLEMENTS]) {
      copyFileSync(file, join(copy, file.slice(DIR.length + 1)));
    }
    const removed = spawnSync(
      "/usr/bin/plutil",
      ["-remove", "NSMicrophoneUsageDescription", join(copy, "voice-launcher-Info.plist")],
      { encoding: "utf8" },
    );
    expect(removed.status, removed.stderr).toBe(0);
    const out = join(copy, "out");
    const result = spawnSync("/bin/sh", [join(copy, "build-voice-launcher.sh"), out], {
      encoding: "utf8",
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-voice-launcher: BUILD_NO_MICROPHONE_USAGE_DESCRIPTION\n");
    expect(existsSync(out)).toBe(false);
  });

  it("refuses an output path that exists", () => {
    const { path } = build();
    const result = spawnSync(BUILD, [path], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-voice-launcher: BUILD_OUTPUT_EXISTS\n");
  });
});

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the launcher accepts only the fixed command", () => {
  it("accepts launch.py's chain", () => {
    expect(validate(501, derivedChain())).toBe("ACCEPTED");
  });

  it("refuses the chain with any one token changed, dropped or added", () => {
    const chain = derivedChain();
    for (let i = 0; i < chain.length; i++) {
      const changed = [...chain];
      changed[i] = `${chain[i]}x`;
      expect(validate(501, changed), `token ${i} changed`).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
      const dropped = chain.filter((_, j) => j !== i);
      expect(validate(501, dropped), `token ${i} dropped`).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
    }
    expect(validate(501, [...chain, "--extra"])).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
  });

  it("holds the host-derived values to the Command Line Tools Python version and a sha256", () => {
    const chain = derivedChain();
    const prefixAt = chain.findIndex((arg) => arg.startsWith("PYTHON_PREFIX="));
    const pythonAt = chain.indexOf("-I") - 1;
    const shaAt = chain.indexOf("--piper-model-sha256") + 1;
    const prefix = chain[prefixAt].slice("PYTHON_PREFIX=".length);
    const versions =
      "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/";
    expect(prefix.startsWith(versions)).toBe(true);
    expect(chain[pythonAt]).toBe(`${prefix}/bin/python${prefix.slice(versions.length)}`);
    const variants: [number, string][] = [
      [prefixAt, "PYTHON_PREFIX=/"],
      [prefixAt, "PYTHON_PREFIX=/usr/local"],
      [prefixAt, "PYTHON_PREFIX=/Library/Developer/CommandLineTools"],
      [prefixAt, `PYTHON_PREFIX=${prefix}/`],
      [prefixAt, `PYTHON_PREFIX=${versions}3.9/../../../../..`],
      [prefixAt, `PYTHON_PREFIX=${versions}3.10`],
      [prefixAt, `PYTHON_PREFIX=${versions}3`],
      [pythonAt, "/bin/sh"],
      [pythonAt, `${prefix}/bin/pip3`],
      [pythonAt, `${prefix}/bin/python3`],
      [pythonAt, `${prefix}/../../../../../../../bin/sh`],
      [pythonAt, `${versions}3.8/bin/python3.8`],
      [shaAt, "0123456789ABCDEF".repeat(4)],
      [shaAt, "0".repeat(63)],
      [shaAt, "0".repeat(65)],
    ];
    for (const [at, value] of variants) {
      const changed = [...chain];
      changed[at] = value;
      expect(validate(501, changed), value).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
    }
  });

  it("refuses to run as root, whatever the argv", () => {
    expect(validate(0, derivedChain())).toBe("VOICE_LAUNCHER_ROOT_REFUSED");
  });

  it("the built binary refuses any other argv with the fixed code, exit 64, and spawns nothing", () => {
    const { path, status, stderr } = build();
    expect(status, stderr).toBe(0);
    const chain = derivedChain();
    const socketAt = chain.indexOf("--socket") + 1;
    const changed = [...chain];
    changed[socketAt] = "/tmp/elsewhere.sock";
    for (const argv of [
      [],
      ["--help"],
      ["/bin/sh", "-c", "true"],
      changed,
      [...chain, "--extra"],
    ]) {
      const result = spawnSync(path, argv, { encoding: "utf8" });
      expect(result.status, argv.join(" ")).toBe(64);
      expect(result.stderr, argv.join(" ")).toBe(REFUSED);
      expect(result.stdout).toBe("");
    }
  });

  it.skipIf(existsSync("/usr/local/libexec/bob/reachy-voice/reachy-voice.sb"))(
    "the built binary spawns /usr/bin/sandbox-exec for the fixed command and exits with its status",
    () => {
      const { path } = build();
      const result = spawnSync(path, derivedChain(), { encoding: "utf8" });
      // No installed profile on this host: sandbox-exec itself reports it.
      expect(result.stderr).toContain(
        "sandbox-exec: /usr/local/libexec/bob/reachy-voice/reachy-voice.sb",
      );
      expect(result.stderr).not.toContain("VOICE_LAUNCHER");
      expect(result.status).not.toBe(0);
      expect(result.status).not.toBe(64);
    },
  );
});
