// bob#356 V2b slice 1a: the voice-launcher, the intended microphone grant holder.
//
// On every platform, the launcher's source Info.plist, its entitlement file and
// its source install-path constants are checked. Reading the embedded Info.plist
// and entitlement back from a built binary is macOS-only. On macOS the build
// script runs for real (clang, ad-hoc codesign with the hardened runtime), the
// built binary is read back and run with refused argv (its exit status and
// output are checked), and the argv validator is driven through a harness
// compiled from the same source, so the accepted command is proven without
// starting a sidecar.

import { afterAll, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
  it("the source Info.plist has NSMicrophoneUsageDescription and the fixed identifier", () => {
    const info = plist(INFO);
    expect(typeof info.NSMicrophoneUsageDescription).toBe("string");
    expect((info.NSMicrophoneUsageDescription as string).trim()).not.toBe("");
    expect(IDENTIFIER).toBe("dev.tps.reachy-voice.launcher");
    expect(info.CFBundleIdentifier).toBe(IDENTIFIER);
  });

  it("the source entitlements file grants audio input and nothing else", () => {
    expect(plist(ENTITLEMENTS)).toEqual({ "com.apple.security.device.audio-input": true });
  });

  it("the source's install path constants match the paths launch.py derives", () => {
    const c = readFileSync(SOURCE, "utf8");
    const py = readFileSync(LAUNCH, "utf8");
    for (const [cName, pyName] of [
      ["INSTALL", "INSTALL"],
      ["PIPER", "PIPER_DIR"],
      ["STATE", "STATE"],
      ["STT_MODEL", "STT_MODEL"],
      ["MICROPHONE_RECORD", "MICROPHONE_RECORD"],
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

// Defined before the source in each harness here: the grant probe's capture
// and identity become stubs, so neither is compiled in (no harness here runs
// the probe; voice-launcher-grant-probe.test.ts does).
const NO_PROBE = `#include <stddef.h>
#define PROBE_CAPTURE no_capture
#define PROBE_IDENTITY no_identity
static long no_capture(void) { return -1; }
struct signing_identity;
static int no_identity(struct signing_identity *identity) {
    (void)identity;
    return 0;
}
`;

let harnessPath: string | undefined;
// The validator, compiled from the same source with its main renamed: prints
// the refusal code, else GRANT_PROBE for the probe's token or ACCEPTED for the
// chain, for argv[3..] run as uid argv[1] and euid argv[2] (euid defaults to uid).
function validate(uid: number, args: string[], euid = uid): string {
  if (!harnessPath) {
    const dir = join(scratch, "harness");
    mkdirSync(dir);
    const source = join(dir, "harness.c");
    writeFileSync(
      source,
      `${NO_PROBE}#define main voice_launcher_main
#include ${JSON.stringify(SOURCE)}
#undef main
#include <stdlib.h>
int main(int argc, char **argv) {
    uid_t uid = (uid_t)strtoul(argv[1], NULL, 10), euid = (uid_t)strtoul(argv[2], NULL, 10);
    const char *refused = refusal(argc - 3, argv + 3, uid, euid);
    puts(refused ? refused : grant_probe_command(argc - 3, argv + 3) ? "GRANT_PROBE" : "ACCEPTED");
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
  const result = spawnSync(harnessPath, [`${uid}`, `${euid}`, ...args], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

// A copy of the build inputs with one changed, built to `out` inside it.
function buildCopy(name: string, change: (dir: string) => void, out = "out") {
  const copy = join(scratch, name);
  mkdirSync(copy);
  for (const file of [BUILD, SOURCE, INFO, ENTITLEMENTS]) {
    copyFileSync(file, join(copy, file.slice(DIR.length + 1)));
  }
  change(copy);
  const target = out.startsWith("/") || out === "out" ? join(copy, out) : out;
  const result = spawnSync("/bin/sh", [join(copy, "build-voice-launcher.sh"), target], {
    encoding: "utf8",
    cwd: copy,
  });
  return { ...result, target: out === "out" ? target : join(copy, out) };
}
function plutil(args: string[]) {
  const result = spawnSync("/usr/bin/plutil", args, { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}
const EMPTY_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict/></plist>
`;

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

  it("reads back from the built binary: exactly the audio-input entitlement, and the embedded Info.plist", () => {
    const { path, status, stderr } = build();
    expect(status, stderr).toBe(0);
    const entitlements = join(scratch, "read-back-entitlements.plist");
    const dumped = spawnSync("/usr/bin/codesign", ["-d", "--entitlements", "-", "--xml", path], {
      encoding: "utf8",
    });
    expect(dumped.status, dumped.stderr).toBe(0);
    writeFileSync(entitlements, dumped.stdout);
    expect(plist(entitlements)).toEqual({ "com.apple.security.device.audio-input": true });
    const embedded = join(scratch, "read-back-info.plist");
    const extracted = spawnSync(
      "/usr/bin/xcrun",
      ["segedit", path, "-extract", "__TEXT", "__info_plist", embedded],
      { encoding: "utf8" },
    );
    expect(extracted.status, extracted.stderr).toBe(0);
    const info = plist(embedded);
    expect(info.CFBundleIdentifier).toBe(IDENTIFIER);
    expect(typeof info.NSMicrophoneUsageDescription).toBe("string");
    expect((info.NSMicrophoneUsageDescription as string).trim()).not.toBe("");
    expect(info).toEqual(plist(INFO));
    const verified = spawnSync(BUILD, ["--verify", path], { encoding: "utf8" });
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toBe(built?.stdout);
  });

  it.each([
    [
      "a plist without NSMicrophoneUsageDescription",
      "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION",
      (dir: string) =>
        plutil(["-remove", "NSMicrophoneUsageDescription", join(dir, "voice-launcher-Info.plist")]),
    ],
    [
      "a plist whose NSMicrophoneUsageDescription is the integer 1",
      "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION",
      (dir: string) =>
        plutil([
          "-replace",
          "NSMicrophoneUsageDescription",
          "-integer",
          "1",
          join(dir, "voice-launcher-Info.plist"),
        ]),
    ],
    [
      "a plist naming another CFBundleIdentifier",
      "BUILD_IDENTIFIER_MISMATCH",
      (dir: string) =>
        plutil([
          "-replace",
          "CFBundleIdentifier",
          "-string",
          "dev.tps.other",
          join(dir, "voice-launcher-Info.plist"),
        ]),
    ],
    [
      "an entitlements file without the audio-input key",
      "BUILD_NO_AUDIO_INPUT_ENTITLEMENT",
      (dir: string) => writeFileSync(join(dir, "voice-launcher.entitlements"), EMPTY_PLIST),
    ],
    [
      "an entitlements file with another entitlement beside audio input",
      "BUILD_UNEXPECTED_ENTITLEMENT",
      (dir: string) =>
        plutil([
          "-insert",
          "com\\.apple\\.security\\.device\\.camera",
          "-bool",
          "true",
          join(dir, "voice-launcher.entitlements"),
        ]),
    ],
  ])("refuses %s with its fixed code and writes no launcher", (name, code, change) => {
    const result = buildCopy(name.replaceAll(" ", "-"), change);
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toBe(`build-voice-launcher: ${code}\n`);
    expect(existsSync(result.target)).toBe(false);
  });

  it("refuses an entitlements dump that fails after the signature verified, with its fixed code and writes no launcher", () => {
    // The copied script's codesign calls go through a shim that logs each
    // call, runs the real codesign, and fails only the entitlements dump.
    let calls = "";
    const result = buildCopy("dump-fails", (dir) => {
      const shim = join(dir, "codesign-shim");
      calls = join(dir, "codesign-calls.log");
      writeFileSync(
        shim,
        `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncase " $* " in *" --entitlements - --xml "*) exit 3 ;; esac\nexec /usr/bin/codesign "$@"\n`,
      );
      chmodSync(shim, 0o755);
      const script = join(dir, "build-voice-launcher.sh");
      const text = readFileSync(script, "utf8");
      expect(text.split("/usr/bin/codesign ").length - 1).toBe(6);
      writeFileSync(script, text.replaceAll("/usr/bin/codesign ", `${shim} `));
    });
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toBe("build-voice-launcher: BUILD_NO_AUDIO_INPUT_ENTITLEMENT\n");
    expect(existsSync(result.target)).toBe(false);
    const log = readFileSync(calls, "utf8").trim().split("\n");
    expect(log.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([
      "--sign -",
      "--verify --strict",
      "-d --verbose=4",
      "-d --entitlements",
    ]);
  });

  it("refuses a relative output path and writes nothing there", () => {
    const result = buildCopy("relative-output", () => {}, "relative-launcher");
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-voice-launcher: BUILD_OUTPUT_NOT_ABSOLUTE\n");
    expect(existsSync(result.target)).toBe(false);
  });

  it("refuses an output path that exists", () => {
    const { path } = build();
    const result = spawnSync(BUILD, [path], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("build-voice-launcher: BUILD_OUTPUT_EXISTS\n");
  });
});

// --verify on binaries built and signed wrongly on purpose: each post-sign
// verification is the one that refuses its case.
let craftedDir: string | undefined;
function crafted(name: string): string {
  if (!craftedDir) {
    craftedDir = join(scratch, "crafted");
    mkdirSync(craftedDir);
    const cc = (out: string, plistPath?: string) => {
      const args = ["clang", "-std=c11", "-O2", "-o", join(craftedDir as string, out), SOURCE];
      args.push("-framework", "CoreFoundation", "-framework", "Security");
      args.push("-framework", "AudioToolbox");
      if (plistPath) args.push(`-Wl,-sectcreate,__TEXT,__info_plist,${plistPath}`);
      const result = spawnSync("/usr/bin/xcrun", args, { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    };
    const otherInfo = join(craftedDir, "other-info.plist");
    copyFileSync(INFO, otherInfo);
    plutil(["-replace", "CFBundleIdentifier", "-string", "dev.tps.other", otherInfo]);
    const noUsageInfo = join(craftedDir, "no-usage-info.plist");
    copyFileSync(INFO, noUsageInfo);
    plutil(["-remove", "NSMicrophoneUsageDescription", noUsageInfo]);
    const integerUsageInfo = join(craftedDir, "integer-usage-info.plist");
    copyFileSync(INFO, integerUsageInfo);
    plutil(["-replace", "NSMicrophoneUsageDescription", "-integer", "1", integerUsageInfo]);
    const extra = join(craftedDir, "extra.entitlements");
    copyFileSync(ENTITLEMENTS, extra);
    plutil(["-insert", "com\\.apple\\.security\\.device\\.camera", "-bool", "true", extra]);
    cc("base", INFO);
    cc("no-plist");
    cc("other-plist", otherInfo);
    cc("no-usage-plist", noUsageInfo);
    cc("integer-usage-plist", integerUsageInfo);
    const sign = (from: string, to: string, flags: string[]) => {
      copyFileSync(join(craftedDir as string, from), join(craftedDir as string, to));
      const result = spawnSync(
        "/usr/bin/codesign",
        ["--sign", "-", "--force", ...flags, join(craftedDir as string, to)],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
    };
    const id = ["--identifier", IDENTIFIER as string];
    const runtime = ["--options", "runtime"];
    const audio = ["--entitlements", ENTITLEMENTS];
    sign("base", "good", [...runtime, ...id, ...audio]);
    sign("base", "no-runtime", [...id, ...audio]);
    sign("base", "other-identifier", [...runtime, "--identifier", "dev.tps.other", ...audio]);
    sign("base", "no-entitlement", [...runtime, ...id]);
    sign("base", "extra-entitlement", [...runtime, ...id, "--entitlements", extra]);
    sign("no-plist", "no-embedded-plist", [...runtime, ...id, ...audio]);
    sign("other-plist", "embedded-other-identifier", [...runtime, ...id, ...audio]);
    sign("no-usage-plist", "embedded-no-usage", [...runtime, ...id, ...audio]);
    sign("integer-usage-plist", "embedded-integer-usage", [...runtime, ...id, ...audio]);
    // The identifier with each dot a dash: a regex match would accept it.
    sign("base", "dash-identifier", [
      ...runtime,
      "--identifier",
      "dev-tps-reachy-voice-launcher",
      ...audio,
    ]);
    sign("base", "tampered", [...runtime, ...id, ...audio]);
    const tampered = readFileSync(join(craftedDir, "tampered"));
    tampered[0x3000] ^= 0xff;
    writeFileSync(join(craftedDir, "tampered"), tampered);
  }
  return join(craftedDir, name);
}

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — build-voice-launcher.sh --verify reads the binary back",
  () => {
    it("accepts a correctly signed launcher", () => {
      const result = spawnSync(BUILD, ["--verify", crafted("good")], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(
        /^identifier=dev\.tps\.reachy-voice\.launcher\ncdhash=[0-9a-f]{40}\nsha256=[0-9a-f]{64}\n$/,
      );
    });

    it.each([
      ["tampered", "BUILD_SIGNATURE_INVALID"],
      ["other-identifier", "BUILD_IDENTIFIER_MISMATCH"],
      ["no-runtime", "BUILD_NOT_ADHOC_RUNTIME"],
      ["no-entitlement", "BUILD_NO_AUDIO_INPUT_ENTITLEMENT"],
      ["extra-entitlement", "BUILD_UNEXPECTED_ENTITLEMENT"],
      ["no-embedded-plist", "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"],
      ["embedded-other-identifier", "BUILD_IDENTIFIER_MISMATCH"],
      ["embedded-no-usage", "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"],
      ["embedded-integer-usage", "BUILD_NO_MICROPHONE_USAGE_DESCRIPTION"],
      ["dash-identifier", "BUILD_IDENTIFIER_MISMATCH"],
    ])("refuses a launcher that is %s with %s", (name, code) => {
      const result = spawnSync(BUILD, ["--verify", crafted(name)], { encoding: "utf8" });
      expect(result.status).toBe(1);
      expect(result.stderr).toBe(`build-voice-launcher: ${code}\n`);
      expect(result.stdout).toBe("");
    });
  },
);

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the launcher's two argv shapes", () => {
  it("accepts launch.py's chain", () => {
    expect(validate(501, derivedChain())).toBe("ACCEPTED");
  });

  it("refuses the earlier release's chain, which passed the player as a PLAYER= parameter and a --player pair", () => {
    const chain = derivedChain();
    expect(chain.filter((arg) => /player|afplay/i.test(arg))).toEqual([]);
    const earlier = [...chain];
    const tts = earlier.findIndex((arg) => arg.startsWith("TTS_DIR="));
    expect(tts).toBeGreaterThan(-1);
    earlier.splice(tts + 1, 0, "-D", "PLAYER=/usr/bin/afplay");
    earlier.splice(earlier.indexOf("--device-mute"), 0, "--player", "/usr/bin/afplay");
    expect(validate(501, earlier)).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
  });

  it("refuses the earlier chain, which named no speech-to-text socket and no model for it", () => {
    const chain = derivedChain();
    const at = chain.findIndex((arg) => arg.startsWith("STT_SOCKET=")) - 1;
    expect(chain[at]).toBe("-D");
    const earlier = [...chain.slice(0, at), ...chain.slice(at + 6, -6)];
    expect(earlier.filter((arg) => /stt|microphone/i.test(arg))).toEqual([]);
    expect(validate(501, earlier)).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
  });

  it("refuses the chain that names no record of a microphone", () => {
    const chain = derivedChain();
    const at = chain.findIndex((arg) => arg.startsWith("MICROPHONE=")) - 1;
    expect(chain[at]).toBe("-D");
    const earlier = [...chain.slice(0, at), ...chain.slice(at + 2, -2)];
    expect(earlier.filter((arg) => /microphone/i.test(arg))).toEqual([]);
    expect(earlier.length).toBe(chain.length - 4);
    expect(validate(501, earlier)).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
  });

  it("checks the Python version and model hash for form only, accepting values launch.py does not derive here", () => {
    const chain = derivedChain();
    const versions =
      "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/";
    const changed = [...chain];
    changed[chain.findIndex((arg) => arg.startsWith("PYTHON_PREFIX="))] =
      `PYTHON_PREFIX=${versions}4.0`;
    changed[chain.indexOf("-I") - 1] = `${versions}4.0/bin/python4.0`;
    changed[chain.indexOf("--piper-model-sha256") + 1] = "f".repeat(64);
    expect(changed).not.toEqual(chain);
    expect(validate(501, changed)).toBe("ACCEPTED");
  });

  it("refuses the chain with any one token altered by an appended character or dropped, or with a token added", () => {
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
    const version = prefix.slice(versions.length);
    expect(chain[pythonAt]).toBe(`${prefix}/bin/python${version}`);
    // A well-formed version that is never the host's: the derived minor plus one.
    const [major, minor] = version.split(".");
    const other = `${major}.${Number(minor) + 1}`;
    expect(other).toMatch(/^[0-9]{1,3}\.[0-9]{1,3}$/);
    expect(other).not.toBe(version);
    // Both tokens moved to that version together are accepted, so each case
    // below that moves only one is refused for the mismatch, not the form.
    const both = [...chain];
    both[prefixAt] = `PYTHON_PREFIX=${versions}${other}`;
    both[pythonAt] = `${versions}${other}/bin/python${other}`;
    expect(validate(501, both)).toBe("ACCEPTED");
    const variants: [number, string][] = [
      [prefixAt, "PYTHON_PREFIX=/"],
      [prefixAt, "PYTHON_PREFIX=/usr/local"],
      [prefixAt, "PYTHON_PREFIX=/Library/Developer/CommandLineTools"],
      [prefixAt, `PYTHON_PREFIX=${prefix}/`],
      [prefixAt, `PYTHON_PREFIX=${versions}3.9/../../../../..`],
      [prefixAt, `PYTHON_PREFIX=${versions}${other}`],
      [prefixAt, `PYTHON_PREFIX=${versions}3`],
      [pythonAt, "/bin/sh"],
      [pythonAt, `${prefix}/bin/pip3`],
      [pythonAt, `${prefix}/bin/python3`],
      [pythonAt, `${prefix}/../../../../../../../bin/sh`],
      [pythonAt, `${versions}${other}/bin/python${other}`],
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

  it("accepts the grant probe's one token, and nothing else that carries it", () => {
    expect(validate(501, ["--grant-probe"])).toBe("GRANT_PROBE");
    const chain = derivedChain();
    for (const argv of [
      ["--grant-probe", "--grant-probe"],
      ["--grant-probe", ""],
      ["--grant-probe", "x"],
      ["x", "--grant-probe"],
      ["--grant-probe=1"],
      ["--grant-probex"],
      ["--grant-prob"],
      ["-grant-probe"],
      ["--GRANT-PROBE"],
      [" --grant-probe"],
      ["--grant-probe", ...chain],
      [...chain, "--grant-probe"],
    ]) {
      expect(validate(501, argv), JSON.stringify(argv)).toBe("VOICE_LAUNCHER_ARGV_REFUSED");
    }
  });

  it("refuses to run as root (uid or euid 0), whatever the argv", () => {
    for (const argv of [derivedChain(), ["--grant-probe"]]) {
      for (const [uid, euid] of [
        [0, 0],
        [501, 0],
        [0, 501],
      ]) {
        expect(validate(uid, argv, euid), `uid ${uid} euid ${euid}`).toBe(
          "VOICE_LAUNCHER_ROOT_REFUSED",
        );
      }
    }
  });

  it("the built binary refuses the listed invalid argv with exit 64, the fixed refusal on stderr and nothing on stdout", () => {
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
      const chain = derivedChain();
      expect(chain[0]).toBe("/usr/bin/sandbox-exec");
      const result = spawnSync(path, chain, { encoding: "utf8" });
      // No installed profile on this host: sandbox-exec itself reports it.
      expect(result.stderr).toContain(
        "sandbox-exec: /usr/local/libexec/bob/reachy-voice/reachy-voice.sb",
      );
      expect(result.stderr).not.toContain("VOICE_LAUNCHER");
      // sandbox-exec run directly with the same arguments (the same missing
      // profile): the launcher exits with exactly that status.
      const direct = spawnSync("/usr/bin/sandbox-exec", chain.slice(1), { encoding: "utf8" });
      expect(direct.status, direct.stderr).not.toBeNull();
      expect(result.status).toBe(direct.status);
    },
  );
});

// ─── run_child: what the spawned child gets, and what it gives back ────────
//
// A harness compiled from the same source calls run_child (the function main
// calls with /usr/bin/sandbox-exec and the validated argv) with a probe
// executable instead, after setting up hostile inherited state: SIGUSR1
// blocked, SIGPIPE and SIGUSR2 ignored, fd 9 open without close-on-exec, an
// extra environment. The probe reports its environment, open fds, blocked
// signals and non-default dispositions, then exits with a chosen status, kills
// itself with a chosen signal, or waits for a signal.

const PROBE = String.raw`#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
    printf("{\"pid\":%d,\"env\":[", (int)getpid());
    for (char **e = environ; *e; e++) printf("%s\"%s\"", e == environ ? "" : ",", *e);
    printf("],\"fds\":[");
    int first = 1;
    for (int fd = 0; fd < 256; fd++)
        if (fcntl(fd, F_GETFD) != -1) { printf("%s%d", first ? "" : ",", fd); first = 0; }
    sigset_t mask;
    sigprocmask(SIG_BLOCK, NULL, &mask);
    printf("],\"blocked\":[");
    first = 1;
    for (int sig = 1; sig < NSIG; sig++)
        if (sigismember(&mask, sig)) { printf("%s%d", first ? "" : ",", sig); first = 0; }
    printf("],\"handled\":[");
    first = 1;
    for (int sig = 1; sig < NSIG; sig++) {
        struct sigaction action;
        if (sig == SIGKILL || sig == SIGSTOP || sigaction(sig, NULL, &action) != 0) continue;
        if (action.sa_handler != SIG_DFL) { printf("%s%d", first ? "" : ",", sig); first = 0; }
    }
    printf("]}\n");
    fflush(stdout);
    if (argc > 1 && strncmp(argv[1], "exit:", 5) == 0) return atoi(argv[1] + 5);
    if (argc > 1 && strncmp(argv[1], "kill:", 5) == 0) { raise(atoi(argv[1] + 5)); return 99; }
    for (;;) pause();
}
`;
let childHarness: { harness: string; probe: string } | undefined;
function childTools() {
  if (!childHarness) {
    const dir = join(scratch, "child");
    mkdirSync(dir);
    writeFileSync(join(dir, "probe.c"), PROBE);
    writeFileSync(
      join(dir, "harness.c"),
      `${NO_PROBE}#define main voice_launcher_main
#include ${JSON.stringify(SOURCE)}
#undef main
#include <fcntl.h>
int main(int argc, char **argv) {
    (void)argc;
    sigset_t blocked;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGUSR1);
    sigprocmask(SIG_BLOCK, &blocked, NULL);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGUSR2, SIG_IGN);
    int fd = open("/dev/null", O_RDONLY);
    if (fd < 0 || dup2(fd, 9) != 9) return 98;
    return run_child(argv[1], argv + 1);
}
`,
    );
    for (const name of ["probe", "harness"]) {
      const cc = spawnSync(
        "/usr/bin/xcrun",
        [
          "clang",
          "-std=c11",
          "-Wall",
          "-Wextra",
          "-Werror",
          "-o",
          join(dir, name),
          join(dir, `${name}.c`),
        ],
        { encoding: "utf8" },
      );
      expect(cc.status, cc.stderr).toBe(0);
    }
    childHarness = { harness: join(dir, "harness"), probe: join(dir, "probe") };
  }
  return childHarness;
}
type Report = { pid: number; env: string[]; fds: number[]; blocked: number[]; handled: number[] };
function runProbe(mode: string) {
  const { harness, probe } = childTools();
  const result = spawnSync(harness, [probe, mode], {
    encoding: "utf8",
    env: { PATH: "/nonexistent", HOME: "/tmp", LANG: "C", FOO: "bar" },
    stdio: ["pipe", "pipe", "pipe", "pipe"],
  });
  return { status: result.status, report: JSON.parse(result.stdout.split("\n")[0]) as Report };
}

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the launcher's child (run_child)", () => {
  it("gets only the fixed environment, whatever the launcher's own", () => {
    expect(runProbe("exit:0").report.env).toEqual(["PATH=/usr/bin:/bin:/usr/sbin:/sbin"]);
  });

  it("has only fds 0, 1 and 2 open", () => {
    expect(runProbe("exit:0").report.fds).toEqual([0, 1, 2]);
  });

  it("starts with an empty signal mask", () => {
    expect(runProbe("exit:0").report.blocked).toEqual([]);
  });

  it("starts with every signal at its default disposition", () => {
    expect(runProbe("exit:0").report.handled).toEqual([]);
  });

  it("passes the child's exit status back", () => {
    expect(runProbe("exit:37").status).toBe(37);
    expect(runProbe("exit:0").status).toBe(0);
  });

  it("passes a terminating signal back as 128 + its number", () => {
    expect(runProbe("kill:9").status).toBe(137);
    expect(runProbe("kill:15").status).toBe(143);
  });

  it.each([
    ["SIGTERM", 15],
    ["SIGINT", 2],
    ["SIGHUP", 1],
    ["SIGQUIT", 3],
  ] as const)("forwards %s sent to the launcher to the child", async (signal, number) => {
    const { harness, probe } = childTools();
    const launcher = spawn(harness, [probe, "wait"], { stdio: ["ignore", "pipe", "pipe"] });
    let childPid = 0;
    try {
      const status = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${signal} did not end the child`)), 5000);
        let out = "";
        launcher.stdout.on("data", (chunk) => {
          out += chunk;
          if (childPid === 0 && out.includes("\n")) {
            childPid = (JSON.parse(out.split("\n")[0]) as Report).pid;
            launcher.kill(signal);
          }
        });
        launcher.on("exit", (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      expect(status).toBe(128 + number);
    } finally {
      for (const pid of [childPid, launcher.pid ?? 0]) {
        if (pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
      }
    }
  });
});
