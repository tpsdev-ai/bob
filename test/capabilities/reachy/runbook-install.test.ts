// bob#356 round 3 — RUNBOOK step 3's failure orders, on real temporary
// directories. The block is extracted from the RUNBOOK itself and run with a
// `sudo` stand-in that drops `-o root -g wheel` and the root chown, simulates
// the pip install, and injects the failure each case names. The layout and
// PIPER_INSTALL state are asserted for every order.
import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { release, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { piperInstallProblems } from "../../../scripts/check-reachy-isolation.mjs";
import { pipCase, pythonWithPip } from "./runbook-pip-gate.js";

const ROOT = realpathSync(join(import.meta.dirname, "../../.."));
const RUNBOOK = join(ROOT, "sidecar/reachy-voice/RUNBOOK.md");
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) rmSync(d, { recursive: true, force: true });
});

/** Section 3's first sh block, with the `<voice>` placeholder filled as the
 *  operator fills it: the block must be the RUNBOOK's, not a copy. */
function step3Block(text: string): string {
  const start = /^## 3\. .*$/m.exec(text);
  if (!start) throw new Error("RUNBOOK has no section 3");
  const rest = text.slice(start.index + start[0].length);
  const end = /^## /m.exec(rest);
  const section = end ? rest.slice(0, end.index) : rest;
  const block = /^```sh\n([\s\S]*?)^```$/m.exec(section);
  if (!block) throw new Error("RUNBOOK section 3 has no sh block");
  return block[1];
}

// The two pin files the block checks: the repository's, replaced here by
// fixture pins, since the stand-in installs hold fixture files.
const PORTAUDIO_PIN = '"$REPO/sidecar/reachy-voice/portaudio.sha256"';
const WAKEWORD_PIN = '"$REPO/sidecar/reachy-voice/wakeword.sha256"';
const PIN_FIXTURES = [
  [PORTAUDIO_PIN, '"$PORTAUDIO_RECORD"'],
  [WAKEWORD_PIN, '"$WAKEWORD_RECORD"'],
] as const;
const RUNBOOK_BLOCK = step3Block(readFileSync(RUNBOOK, "utf8")).replaceAll("<voice>", "voice");
const BLOCK = PIN_FIXTURES.reduce(
  (block, [pin, fixture]) => block.replace(pin, fixture),
  RUNBOOK_BLOCK,
);
const PORTAUDIO = "_sounddevice_data/portaudio-binaries/libportaudio.dylib";
const PORTAUDIO_BYTES = "fixture portaudio\n";
const WAKE_LIBRARY = "pymicro_wakeword/lib/libtensorflowlite_c.dylib";
const WAKE_MODEL = "pymicro_wakeword/models/hey_jarvis.tflite";
const WAKE_BYTES = "fixture wake word file\n";
const pinLine = (path: string, bytes: string) =>
  `${createHash("sha256").update(bytes).digest("hex")}  ${path}\n`;
const PORTAUDIO_LINE = pinLine(PORTAUDIO, PORTAUDIO_BYTES);
const LIBRARY_LINE = pinLine(WAKE_LIBRARY, WAKE_BYTES);
const MODEL_LINE = pinLine(WAKE_MODEL, WAKE_BYTES);
const OTHER_LINE = pinLine("installed.txt", "installed\n"); // the simulated pip's mark

// A `sudo` stand-in. It drops the ownership flags and the root chown. With
// SHIM_REAL_PYTHON it hands the pip call to real pip. Without it the call fails
// with SHIM_FAIL_PIP=1, or else makes a directory with installed.txt as its mark,
// the fixture PortAudio library (other bytes with SHIM_OTHER_PORTAUDIO=1) and the
// wake word's library and model (SHIM_OTHER_WAKE names the one that gets other
// bytes). The other SHIM_FAIL_* variables fail the `install` whose arguments match
// a pattern (INSTALL), `cp` (VOICE), the inspection of lib (INSPECT) and the
// renames lib to lib.old (MOVE), lib.new to lib (SWAP) and lib.old to lib
// (RESTORE). A failed rename moves nothing;
// RESTORE, and SWAP with SHIM_SWAP_TARGET=occupied, leave a directory in lib.
const SHIM = `#!/bin/bash
set -u
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-g|-u) shift 2 ;;
    -n|-E|-H|-S|-k) shift ;;
    --) shift; break ;;
    -*) shift ;;
    *) break ;;
  esac
done
[ $# -gt 0 ] || exit 0
if [ "$1" = chown ]; then exit 0; fi
if [ "$1" = cp ]; then
  if [ "\${SHIM_FAIL_VOICE:-0}" = 1 ]; then exit 1; fi
  exec "$@"
fi
if [ "$1" = install ]; then
  case "$*" in \${SHIM_FAIL_INSTALL:-none}) exit 1 ;; esac
  args=()
  skip=0
  for arg in "$@"; do
    case "$arg" in
      -o|-g) skip=1 ;;
      *) if [ "$skip" = 1 ]; then skip=0; else args+=("$arg"); fi ;;
    esac
  done
  exec "\${args[@]}"
fi
if [ "$1" = /usr/bin/python3 ]; then
  if [ "\${2:-}" = "-I" ] && [ "\${3:-}" = "-m" ] && [ "\${4:-}" = pip ]; then
    shift 4
    if [ -n "\${SHIM_PIP_ARGS:-}" ]; then printf "%s\\n" "$@" > "$SHIM_PIP_ARGS"; fi
    if [ -n "\${SHIM_REAL_PYTHON:-}" ]; then
      # Real pip with the block's own arguments, except -r, which names the
      # fixture requirements; the bytecode cache is forced outside the target.
      args=()
      while [ $# -gt 0 ]; do
        case "$1" in
          -r) args+=(-r "$SHIM_PIP_REQUIREMENTS"); shift 2 ;;
          *) args+=("$1"); shift ;;
        esac
      done
      # Without the stand-ins: on Linux pip asks uname for more than they answer.
      PATH=\${PATH#*:} exec "$SHIM_REAL_PYTHON" -I -X "pycache_prefix=$SHIM_PYCACHE_PREFIX" -m pip "\${args[@]}"
    fi
    target=
    while [ $# -gt 0 ]; do
      case "$1" in
        --target) target=$2; shift 2 ;;
        *) shift ;;
      esac
    done
    if [ "\${SHIM_FAIL_PIP:-0}" = 1 ]; then exit 1; fi
    mkdir -p "$target/_sounddevice_data/portaudio-binaries"
    printf "installed\\n" > "$target/installed.txt"
    if [ "\${SHIM_OTHER_PORTAUDIO:-0}" = 1 ]; then
      printf "another library\\n" > "$target/${PORTAUDIO}"
    else
      printf "fixture portaudio\\n" > "$target/${PORTAUDIO}"
    fi
    mkdir -p "$target/pymicro_wakeword/lib" "$target/pymicro_wakeword/models"
    for file in "${WAKE_LIBRARY}" "${WAKE_MODEL}"; do
      if [ "\${SHIM_OTHER_WAKE:-}" = "$file" ]; then
        printf "another file\\n" > "$target/$file"
      else
        printf "fixture wake word file\\n" > "$target/$file"
      fi
    done
    exit 0
  fi
  if [ "\${2:-}" = "-I" ] && [ "\${3:-}" = "-c" ]; then
    script=\${4:-}
    case "$script" in
      *os.lstat*)
        if [ "\${SHIM_FAIL_INSPECT:-0}" = 1 ]; then exit 1; fi ;;
      *os.rename*)
        src=\${5:-}
        dst=\${6:-}
        if [ "$(basename "$src")" = lib ] && [ "$(basename "$dst")" = lib.old ] &&
          [ "\${SHIM_FAIL_MOVE:-0}" = 1 ]; then
          exit 1
        fi
        if [ "$(basename "$src")" = lib.new ] && [ "$(basename "$dst")" = lib ] &&
          [ "\${SHIM_FAIL_SWAP:-0}" = 1 ]; then
          if [ "\${SHIM_SWAP_TARGET:-0}" = occupied ]; then mkdir -p "$dst/inside"; fi
          exit 1
        fi
        if [ "$(basename "$src")" = lib.old ] && [ "$(basename "$dst")" = lib ] &&
          [ "\${SHIM_FAIL_RESTORE:-0}" = 1 ]; then
          mkdir -p "$dst/inside"
          exit 1
        fi ;;
    esac
  fi
  exec "$@"
fi
exec "$@"
`;

type Injection = {
  pip?: boolean;
  portaudio?: boolean;
  portaudioRecord?: string[];
  wakeFile?: string;
  wakeRecord?: string[];
  machine?: string;
  macos?: string;
  inspect?: boolean;
  move?: boolean;
  swap?: "fail" | "occupied";
  restore?: boolean;
  /** The pattern of the `install` call that fails. */
  install?: string;
  voice?: boolean;
};

function run(
  inject: Injection = {},
  seed: { libOld?: boolean } = {},
  opts: { block?: string; env?: Record<string, string> } = {},
) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "rv-step3-")));
  scratch.push(d);
  const piper = join(d, "piper");
  mkdirSync(join(piper, "lib"), { recursive: true, mode: 0o755 });
  writeFileSync(join(piper, "lib/old.txt"), "old\n");
  mkdirSync(join(d, "install"));
  // A previous install's files, so a failure state can be told apart from an
  // install that overwrote them, and the hash command can succeed on its own.
  writeFileSync(join(piper, "piper"), "old entry\n");
  writeFileSync(join(piper, "voice.onnx"), "old voice\n");
  writeFileSync(join(piper, "voice.onnx.json"), "{}\n");
  writeFileSync(join(d, "voice.onnx"), "voice\n");
  writeFileSync(join(d, "voice.onnx.json"), "{}\n");
  const portaudioRecord = join(d, "portaudio.sha256");
  writeFileSync(portaudioRecord, (inject.portaudioRecord ?? [PORTAUDIO_LINE]).join(""));
  const wakewordRecord = join(d, "wakeword.sha256");
  writeFileSync(wakewordRecord, (inject.wakeRecord ?? [LIBRARY_LINE, MODEL_LINE]).join(""));
  if (seed.libOld) {
    mkdirSync(join(piper, "lib.old"), { mode: 0o755 });
    writeFileSync(join(piper, "lib.old/old.txt"), "old\n");
  }
  const bin = join(d, "bin");
  mkdirSync(bin, { mode: 0o755 });
  writeFileSync(join(bin, "sudo"), SHIM);
  chmodSync(join(bin, "sudo"), 0o755);
  // The Mac the block looks at: each stand-in answers the one question it is for.
  for (const [tool, question, answer] of [
    ["uname", "-m", inject.machine ?? "arm64"],
    ["sw_vers", "-productVersion", inject.macos ?? "15.0"],
  ] as const) {
    writeFileSync(
      join(bin, tool),
      `#!/bin/sh\n[ "$*" = "${question}" ] || exit 64\necho "${answer}"\n`,
    );
    chmodSync(join(bin, tool), 0o755);
  }
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    PIPER_DIR: piper,
    INSTALL: join(d, "install"),
    REPO: ROOT,
    SHIM_FAIL_PIP: inject.pip ? "1" : "0",
    SHIM_OTHER_PORTAUDIO: inject.portaudio ? "1" : "0",
    SHIM_OTHER_WAKE: inject.wakeFile ?? "",
    PORTAUDIO_RECORD: portaudioRecord,
    WAKEWORD_RECORD: wakewordRecord,
    SHIM_FAIL_INSPECT: inject.inspect ? "1" : "0",
    SHIM_FAIL_MOVE: inject.move ? "1" : "0",
    SHIM_FAIL_SWAP: inject.swap ? "1" : "0",
    SHIM_FAIL_RESTORE: inject.restore ? "1" : "0",
    SHIM_FAIL_INSTALL: inject.install ?? "none",
    SHIM_FAIL_VOICE: inject.voice ? "1" : "0",
    SHIM_SWAP_TARGET: inject.swap === "occupied" ? "occupied" : "0",
    SHIM_PIP_ARGS: join(d, "pip-args"),
    ...opts.env,
  };
  const r = spawnSync(
    "bash",
    [
      "-c",
      `${opts.block ?? BLOCK}\nstatus=$?\nprintf '\\nPIPER_INSTALL=%s\\n' "$PIPER_INSTALL"\nexit $status`,
    ],
    { cwd: d, env, encoding: "utf8", timeout: 60_000 },
  );
  expect(r.error).toBeUndefined();
  const state = /^PIPER_INSTALL=(.+)$/m.exec(r.stdout)?.[1];
  const read = (p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      return null;
    }
  };
  return {
    piper,
    install: join(d, "install"),
    portaudioRecord,
    wakewordRecord,
    status: r.status,
    output: `${r.stdout ?? ""}${r.stderr ?? ""}`,
    state,
    lib: existsSync(join(piper, "lib/old.txt")),
    installed: existsSync(join(piper, "lib/installed.txt")),
    libNew: existsSync(join(piper, "lib.new/installed.txt")),
    libOld: existsSync(join(piper, "lib.old/old.txt")),
    entry: read(join(piper, "piper")),
    voice: read(join(piper, "voice.onnx")),
    voiceJson: read(join(piper, "voice.onnx.json")),
    nestedInLib: existsSync(join(piper, "lib/lib")),
    nestedInOld: existsSync(join(piper, "lib.old/lib")),
    pipArgs: read(join(d, "pip-args"))?.split("\n") ?? null,
  };
}

describe("bob#356 V2b — RUNBOOK step 5's record of the microphone", () => {
  it("its block writes the UID as one line, for root, mode 0644 also under umask 077; over a record with a second hard link, or a link to a file or a directory, it puts a new file", () => {
    const text = readFileSync(RUNBOOK, "utf8");
    const block = /^```sh\n(MICROPHONE_UID=[\s\S]*?)^```$/m.exec(text)?.[1] ?? "";
    expect(block).toContain("sudo install -o root -g wheel -m 0644 ");
    const uid = "Maker:Speaker phone $HOME:1,2";
    const at = '"$INSTALL/microphone.record"';
    for (const before of [
      "",
      `echo old > ${at}; ln ${at} "$INSTALL/other"`,
      `echo old > "$INSTALL/other"; ln -s other ${at}`,
      `mkdir "$INSTALL/other"; ln -s other ${at}`,
    ]) {
      const filled = `umask 077; mkdir "$INSTALL"; ${before}\n${block.replace("<the uid>", uid)}`;
      const { install, output, status } = run({}, {}, { block: filled });
      const record = join(install, "microphone.record");
      expect(status, output).toBe(0);
      expect(existsSync(record), output).toBe(true);
      expect(readFileSync(record, "utf8")).toBe(`${uid}\n`);
      const now = lstatSync(record);
      expect([now.isFile(), now.mode & 0o777, now.nlink], before).toEqual([true, 0o644, 1]);
      const other = join(install, "other");
      if (before.startsWith("mkdir")) expect(readdirSync(other)).toEqual([]);
      else if (before) expect(readFileSync(other, "utf8")).toBe("old\n");
      expect(readdirSync(install).length).toBe(before ? 2 : 1);
    }
  });

  it("with a folder in the record's place, or in its new file's, the block fails, says so and puts nothing into the folder", () => {
    const text = readFileSync(RUNBOOK, "utf8");
    const block = /^```sh\n(MICROPHONE_UID=[\s\S]*?)^```$/m.exec(text)?.[1] ?? "";
    for (const name of ["microphone.record", "microphone.record.new"]) {
      const filled = `mkdir -p "$INSTALL/${name}"\n${block.replace("<the uid>", "a uid")}`;
      const { install, output, status } = run({}, {}, { block: filled });
      expect(status, name).not.toBe(0);
      expect(output).toContain("reachy-voice: the record was not written.");
      expect(readdirSync(join(install, name)), name).toEqual([]);
      if (name.endsWith(".new")) expect(readdirSync(install)).toEqual([name]);
    }
  });
});

describe("bob#356 — RUNBOOK step 3's failure orders", () => {
  /** The files of one record were not verified, and the install from before is as it was. */
  function expectUnverified(
    r: ReturnType<typeof run>,
    [record, state] = ["wakeword.sha256", "wakeword-unverified"],
  ) {
    expect(r.state).toBe(state);
    expect(r.status).not.toBe(0);
    expect([r.lib, r.installed, r.libNew, r.libOld]).toEqual([true, false, true, false]);
    expect([r.entry, r.voice, r.voiceJson]).toEqual(["old entry\n", "old voice\n", "{}\n"]);
    expect(r.output).toContain(`could not be verified against ${record} (PIPER_INSTALL=${state})`);
  }

  it("runs the block the RUNBOOK holds, not a copy", () => {
    // With the two pin files' paths put back, each in its one place, BLOCK is the
    // RUNBOOK's block, in which the operator has filled in the voice.
    let restored = BLOCK;
    for (const [pin, fixture] of PIN_FIXTURES) {
      expect(BLOCK.split(fixture), fixture).toHaveLength(2);
      restored = restored.replace(fixture, pin);
    }
    expect(restored).toBe(RUNBOOK_BLOCK);
    expect(BLOCK).toContain("PIPER_INSTALL=failed");
    expect(BLOCK).toContain("swap-dir-present");
    expect(BLOCK).toContain("inspect-failed");
    expect(BLOCK).toContain("restore-failed");
  });

  it("each link inside the RUNBOOK leads to one of its headings", () => {
    const text = readFileSync(RUNBOOK, "utf8");
    const anchors = [...text.matchAll(/^#+ (.*)$/gm)].map(([, heading = ""]) =>
      heading
        .toLowerCase()
        .replace(/[^\w\- ]/g, "")
        .replaceAll(" ", "-"),
    );
    const links = [...text.matchAll(/\]\(#([^)]*)\)/g)].map(([, link]) => link);
    expect(links).toContain("the-speech-to-text-program");
    expect(links.filter((link = "") => !anchors.includes(link))).toEqual([]);
  });

  it("a successful install exits 0 and hashes the installed files", () => {
    const r = run();
    expect(r.state).toBe("ok");
    expect(r.status).toBe(0);
    expect(r.lib).toBe(false);
    expect(r.installed).toBe(true);
    expect(r.libOld).toBe(false);
    expect(r.entry).toBe(readFileSync(join(ROOT, "sidecar/reachy-voice/piper-entry.py"), "utf8"));
    expect(r.output).toMatch(/[0-9a-f]{64} {2}.*\/piper\/piper/);
    const portaudio = createHash("sha256").update(PORTAUDIO_BYTES).digest("hex");
    expect(r.output).toContain(`${portaudio}  ${r.piper}/lib/${PORTAUDIO}`);
    const wake = createHash("sha256").update(WAKE_BYTES).digest("hex");
    for (const file of [WAKE_LIBRARY, WAKE_MODEL]) {
      expect(r.output).toContain(`${wake}  ${r.piper}/lib/${file}`);
    }
  });

  it("installs the sidecar, the ears, the microphone, both profiles, the proof tools and the job's derivation", () => {
    const { install } = run();
    const files = readdirSync(install).sort();
    expect(files).toEqual([
      "ears.py",
      "egress-probe.py",
      "launch.py",
      "microphone.py",
      "proof.py",
      "reachy-stt.sb",
      "reachy-voice.sb",
      "sidecar.py",
    ]);
    for (const file of files) {
      const source = readFileSync(join(ROOT, "sidecar/reachy-voice", file));
      expect(readFileSync(join(install, file)).equals(source), file).toBe(true);
    }
  });

  it.each([WAKE_LIBRARY, WAKE_MODEL])(
    "a %s that does not match its pin stops the install before the swap",
    (wakeFile) => {
      const r = run({ wakeFile });
      expectUnverified(r);
    },
  );

  // Each whole hash in these records is the installed file's own.
  it.each([
    ["without the model's line", [LIBRARY_LINE]],
    ["without the library's line", [MODEL_LINE]],
    ["with a broken line", [LIBRARY_LINE, MODEL_LINE.replace("  ", " ")]],
    ["with a hash one digit short", [LIBRARY_LINE, MODEL_LINE.slice(1)]],
    ["with a hash that is not hexadecimal", [LIBRARY_LINE, MODEL_LINE.replace(/^./, "g")]],
    ["with the model's line without a hash", [LIBRARY_LINE, `${WAKE_MODEL}\n`]],
    ["with the library's line without a hash", [`${WAKE_LIBRARY}\n`, MODEL_LINE]],
    ["with the same line twice", [LIBRARY_LINE, LIBRARY_LINE]],
    ["with another path for the model", [LIBRARY_LINE, OTHER_LINE]],
    ["with another path for the library", [OTHER_LINE, MODEL_LINE]],
    ["with both lines and one of them again", [LIBRARY_LINE, MODEL_LINE, MODEL_LINE]],
    ["with a third line", [LIBRARY_LINE, MODEL_LINE, OTHER_LINE]],
    [
      "with a zero byte before the last line end",
      [LIBRARY_LINE, MODEL_LINE.replaceAll("\n", "\0\n")],
    ],
    ["with a carriage return", [LIBRARY_LINE, MODEL_LINE.replaceAll("\n", "\r\n")]],
    ["without the last line end", [LIBRARY_LINE, MODEL_LINE.trimEnd()]],
    ["that is empty", []],
  ])("a wakeword.sha256 %s stops the install before the swap", (_, wakeRecord) => {
    expectUnverified(run({ wakeRecord }));
  });

  it.each([
    ["shasum", 1],
    ["shasum", 2],
    ["cmp", 1],
    ["cmp", 2],
  ])(
    "when %s does its work and ends with the status %i the install stops before the swap, with the right record and with one that lacks a hash",
    (program, status) => {
      const block = BLOCK.replace(
        `/usr/bin/${program} `,
        `sh -c '/usr/bin/${program} "$@"; exit ${status}' sh `,
      );
      expect(block).not.toBe(BLOCK);
      for (const wakeRecord of [
        [LIBRARY_LINE, MODEL_LINE],
        [LIBRARY_LINE, `${WAKE_MODEL}\n`],
        [`${WAKE_LIBRARY}\n`, MODEL_LINE],
      ]) {
        expectUnverified(run({ wakeRecord }, {}, { block }));
      }
    },
  );

  it.each([
    ["an Intel Mac", { machine: "x86_64" }],
    ["macOS 14", { macos: "14.7.1" }],
    ["a version that cannot be read", { macos: "" }],
  ])("%s is refused before pip runs", (_, mac) => {
    const r = run(mac);
    expect(r.state).toBe("wrong-mac");
    expect(r.status).not.toBe(0);
    expect(r.pipArgs).toBeNull();
    expect(r.lib).toBe(true);
    expect(r.entry).toBe("old entry\n");
    expect(r.output).toContain("PIPER_INSTALL=wrong-mac");
  });

  it.skipIf(process.platform !== "darwin")(
    "the condition for the Mac is true on one with Apple's chip and macOS 15 or later, with the real programs under zsh",
    () => {
      const condition = /^if ! \{ (.+); \}; then$/m.exec(RUNBOOK_BLOCK)?.[1];
      const r = spawnSync("/bin/zsh", ["-f", "-c", condition ?? "exit 99"], {
        env: { PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      expect(r.stderr).toBe("");
      // macOS 15 is Darwin 24.
      const supported = process.arch === "arm64" && Number.parseInt(release(), 10) >= 24;
      expect(r.status).toBe(supported ? 0 : 1);
    },
  );

  it("names the same platform for pip as the macOS job does", () => {
    const args = run().pipArgs ?? [];
    expect(args[args.indexOf("--platform") + 1]).toBe("macosx_15_0_arm64");
    const workflow = readFileSync(join(ROOT, ".github/workflows/voice-launcher.yml"), "utf8");
    expect(workflow.match(/--platform \S+/g)).toEqual(["--platform macosx_15_0_arm64"]);
  });

  it.each<[string, Injection]>([
    ["PortAudio library that does not match its pin", { portaudio: true }],
    ["portaudio.sha256 with another path", { portaudioRecord: [OTHER_LINE] }],
    [
      "portaudio.sha256 with a second line without a hash",
      { portaudioRecord: [PORTAUDIO_LINE, `${PORTAUDIO}\n`] },
    ],
    [
      "portaudio.sha256 with a zero byte before the line end",
      { portaudioRecord: [PORTAUDIO_LINE.replaceAll("\n", "\0\n")] },
    ],
  ])("a %s stops the install before the swap", (_, inject) => {
    expectUnverified(run(inject), ["portaudio.sha256", "portaudio-mismatch"]);
  });

  it("gives pip this checkout's requirements and these options, and nothing else", () => {
    const r = run();
    expect(r.pipArgs).toEqual([
      "install",
      "--no-deps",
      "--only-binary=:all:",
      "--require-hashes",
      "--platform",
      "macosx_15_0_arm64",
      "--no-compile",
      "--target",
      join(r.piper, "lib.new"),
      "-r",
      join(ROOT, "sidecar/reachy-voice/piper-requirements.txt"),
      "",
    ]);
  });

  it("a failed pip install leaves lib and the entry install alone", () => {
    const r = run({ pip: true });
    expect(r.state).toBe("failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(true);
    expect(r.libNew).toBe(false);
    expect(r.libOld).toBe(false);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
    expect(r.output).toContain("the Piper install did not complete (failed)");
  });

  it("a lib.old left after cleanup refuses to start the swap, before pip", () => {
    const r = run({}, { libOld: true });
    expect(r.state).toBe("swap-dir-present");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(true);
    expect(r.libNew).toBe(false);
    expect(r.libOld).toBe(true);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
    expect(r.output).toContain("refusing to start the swap");
  });

  it("a move-aside rename that fails leaves the old lib in place", () => {
    const r = run({ move: true });
    expect(r.state).toBe("move-failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(true);
    expect(r.libNew).toBe(true);
    expect(r.libOld).toBe(false);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
  });

  it("a failed entry install sets install-failed and skips the rest of the install", () => {
    const r = run({ install: "*/piper-entry.py *" });
    expect(r.state).toBe("install-failed");
    expect(r.status).not.toBe(0);
    expect(r.installed).toBe(true);
    expect(r.entry).toBe("old entry\n");
    expect(r.voice).toBe("old voice\n");
    expect(r.voiceJson).toBe("{}\n");
    expect(r.output).toContain("PIPER_INSTALL=install-failed");
  });

  it.each([
    ["copy of the sidecar's own files", "*/ears.py *"],
    ["creation of the install directories", "install -d *"],
  ])("a failed %s alone stops the block before Piper, with the old lib in place", (_, install) => {
    const r = run({ install });
    expect(r.state).toBe("sidecar-failed");
    expect(r.status).not.toBe(0);
    expect(r.pipArgs).toBeNull();
    expect([r.lib, r.installed, r.libNew, r.libOld]).toEqual([true, false, false, false]);
    expect([r.entry, r.voice, r.voiceJson]).toEqual(["old entry\n", "old voice\n", "{}\n"]);
    expect(r.output).toContain("the sidecar's own files could not be installed");
  });

  it("a failed voice copy sets voice-failed and fails the block", () => {
    const r = run({ voice: true });
    expect(r.state).toBe("voice-failed");
    expect(r.status).not.toBe(0);
    expect(r.entry).toBe(readFileSync(join(ROOT, "sidecar/reachy-voice/piper-entry.py"), "utf8"));
    expect(r.voice).toBe("old voice\n");
    expect(r.voiceJson).toBe("{}\n");
    expect(r.output).toContain("PIPER_INSTALL=voice-failed");
  });

  it("a swap rename that fails restores the old lib", () => {
    const r = run({ swap: "fail" });
    expect(r.state).toBe("swap-failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(true);
    expect(r.libNew).toBe(true);
    expect(r.libOld).toBe(false);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
  });

  it("an occupied lib fails the swap instead of nesting one directory inside another", () => {
    const r = run({ swap: "occupied" });
    expect(r.state).toBe("restore-failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(false);
    expect(r.libNew).toBe(true);
    expect(r.libOld).toBe(true);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
  });

  it("a failed restore reports the state and what the operator must do", () => {
    const r = run({ swap: "fail", restore: true });
    expect(r.state).toBe("restore-failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(false);
    expect(r.libNew).toBe(true);
    expect(r.libOld).toBe(true);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
    expect(r.output).toContain("could not be moved back");
    expect(r.output).toContain("move the good one to");
  });

  it("an inspection that fails is not read as an absent lib", () => {
    const r = run({ inspect: true });
    expect(r.state).toBe("inspect-failed");
    expect(r.status).not.toBe(0);
    expect(r.lib).toBe(true);
    expect(r.libNew).toBe(true);
    expect(r.libOld).toBe(false);
    expect(r.entry).toBe("old entry\n");
    expect(r.nestedInLib || r.nestedInOld).toBe(false);
    expect(r.output).toContain("the Piper install did not complete (inspect-failed)");
  });
});

// RUNBOOK step 3's block with REAL pip: the `sudo` stand-in hands the pip call
// to a python3 that has pip, with the block's own flags. Only `-r` is
// redirected, to a requirements file pinning a wheel built here (one Python
// module), and `-X pycache_prefix` puts any compiled bytecode in a cache
// outside the target (`-I` ignores PYTHON* variables, `-X` still applies).
// pip reads no index, config file or cache. The block's own renames leave the
// install in `$PIPER_DIR/lib`, and piperInstallProblems verifies it.
const PROBE = pythonWithPip();
const PY = PROBE.python;
const ME = process.getuid?.() ?? -1;

// A wheel holding one module, its METADATA, WHEEL and a hashed RECORD.
const WHEEL_PY = `
import base64, hashlib, sys, zipfile
info = "fixture_pkg-1.0.dist-info"
files = {
    "fixture_pkg/__init__.py": b"VALUE = 1\\n",
    "_sounddevice_data/portaudio-binaries/libportaudio.dylib": b"fixture portaudio\\n",
    "pymicro_wakeword/lib/libtensorflowlite_c.dylib": b"fixture wake word file\\n",
    "pymicro_wakeword/models/hey_jarvis.tflite": b"fixture wake word file\\n",
    info + "/METADATA": b"Metadata-Version: 2.1\\nName: fixture-pkg\\nVersion: 1.0\\n",
    info + "/WHEEL": b"Wheel-Version: 1.0\\nGenerator: bob-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",
}
def digest(b):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b"=").decode()
record = "".join("%s,%s,%d\\n" % (p, digest(b), len(b)) for p, b in files.items())
record += info + "/RECORD,,\\n"
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for p, b in files.items():
        z.writestr(p, b)
    z.writestr(info + "/RECORD", record)
`;

function realPip() {
  const f = realpathSync(mkdtempSync(join(tmpdir(), "rv-pip-")));
  scratch.push(f);
  for (const sub of ["wheels", "pycache", "tmp", "home"]) mkdirSync(join(f, sub));
  const wheel = join(f, "wheels/fixture_pkg-1.0-py3-none-any.whl");
  const built = spawnSync(PY as string, ["-I", "-B", "-c", WHEEL_PY, wheel], {
    encoding: "utf8",
    timeout: 30_000,
  });
  expect(built.status).toBe(0);
  const sha = createHash("sha256").update(readFileSync(wheel)).digest("hex");
  const requirements = join(f, "requirements.txt");
  writeFileSync(
    requirements,
    `--no-index\n--find-links ${join(f, "wheels")}\nfixture-pkg==1.0 \\\n    --hash=sha256:${sha}\n`,
  );
  const env = {
    SHIM_REAL_PYTHON: PY as string,
    SHIM_PIP_REQUIREMENTS: requirements,
    SHIM_PYCACHE_PREFIX: join(f, "pycache"),
    PIP_NO_INDEX: "1",
    PIP_CONFIG_FILE: "/dev/null",
    PIP_DISABLE_PIP_VERSION_CHECK: "1",
    PIP_NO_CACHE_DIR: "1",
    TMPDIR: join(f, "tmp"),
    HOME: join(f, "home"),
  };
  return { requirements, env };
}

describe("bob#356 — RUNBOOK step 3 with real pip, verified by piperInstallProblems", () => {
  pipCase(
    "the block's install passes the verifier",
    PROBE,
    () => {
      const { requirements, env } = realPip();
      const r = run({}, {}, { env });
      expect(r.state).toBe("ok");
      expect(r.status).toBe(0);
      expect(
        piperInstallProblems({
          piperDir: r.piper,
          requirements,
          portaudioRecord: r.portaudioRecord,
          wakewordRecord: r.wakewordRecord,
          owners: [ME],
        }),
      ).toEqual([]);
    },
    120_000,
  );

  pipCase(
    "without --no-compile the external bytecode is refused as a hashless RECORD line outside lib",
    PROBE,
    () => {
      const { requirements, env } = realPip();
      const block = BLOCK.replace(/[ \t]--no-compile\b/g, "");
      expect(block).not.toContain("--no-compile");
      const r = run({}, {}, { block, env });
      expect(r.state).toBe("ok");
      expect(r.status).toBe(0);
      const lib = join(r.piper, "lib");
      const problems = piperInstallProblems({
        piperDir: r.piper,
        requirements,
        portaudioRecord: r.portaudioRecord,
        wakewordRecord: r.wakewordRecord,
        owners: [ME],
      });
      expect(problems).toHaveLength(1);
      const m = /^(.+) is listed in (.+) without a hash$/.exec(problems[0] ?? "");
      expect(m?.[1]).toEndWith(".pyc");
      expect(m?.[1].startsWith(lib + sep)).toBe(false);
      expect(m?.[2]).toBe(join(lib, "fixture_pkg-1.0.dist-info/RECORD"));
    },
    120_000,
  );

  pipCase(
    "an installed source file changed after the install is refused by its RECORD hash",
    PROBE,
    () => {
      const { requirements, env } = realPip();
      const r = run({}, {}, { env });
      expect(r.state).toBe("ok");
      const source = join(r.piper, "lib/fixture_pkg/__init__.py");
      writeFileSync(source, readFileSync(source, "utf8").replace("VALUE = 1", "VALUE = 2"));
      expect(
        piperInstallProblems({
          piperDir: r.piper,
          requirements,
          portaudioRecord: r.portaudioRecord,
          wakewordRecord: r.wakewordRecord,
          owners: [ME],
        }),
      ).toEqual([
        `${source} does not match the hash in ${join(r.piper, "lib/fixture_pkg-1.0.dist-info/RECORD")}`,
      ]);
    },
    120_000,
  );
});

// The RUNBOOK's block for Silero's model, with a `curl` stand-in that writes
// the bytes of the case; a case may put the sha256 of those bytes in the block.
describe("bob#356 — RUNBOOK step 3's Silero model", () => {
  const block = /^```sh\n(SILERO_COMMIT=[\s\S]*?)^```$/m.exec(readFileSync(RUNBOOK, "utf8"))?.[1];
  const pinned = (name: string) => /^[0-9a-f]+$/m.exec(block?.split(`${name}=`)[1] ?? "")?.[0];

  function fetchModel(sha256?: string, curlStatus = 0) {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "rv-silero-")));
    scratch.push(d);
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "sudo"), SHIM);
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash\nout=\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\n` +
        `printf '%s\\n' "$1" > "$URL_FILE"\nprintf 'model' > "$out"\nexit ${curlStatus}\n`,
    );
    for (const tool of ["sudo", "curl"]) chmodSync(join(bin, tool), 0o755);
    const script = sha256
      ? block?.replace(/^SILERO_SHA256=.*$/m, `SILERO_SHA256=${sha256}`)
      : block;
    const r = spawnSync("bash", ["-c", script ?? "exit 99"], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        PIPER_DIR: join(d, "piper"),
        TMPDIR: d,
        URL_FILE: join(d, "url"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    return {
      r,
      url: readFileSync(join(d, "url"), "utf8").trim(),
      installed: join(d, "piper/models"),
    };
  }

  it("installs the file it fetched by its commit when the sha256 is the recorded one", () => {
    const sha = createHash("sha256").update("model").digest("hex");
    const { r, url, installed } = fetchModel(sha);
    expect(r.status, r.stderr).toBe(0);
    expect(url).toBe(
      `https://raw.githubusercontent.com/snakers4/silero-vad/${pinned("SILERO_COMMIT")}/files/silero_vad.onnx`,
    );
    expect(readFileSync(join(installed, "silero_vad.onnx"), "utf8")).toBe("model");
    expect(r.stdout).toContain(sha);
  });

  it("installs nothing when the sha256 differs or the fetch fails", () => {
    const sha = createHash("sha256").update("model").digest("hex");
    for (const { r, installed } of [fetchModel(), fetchModel(sha, 22)]) {
      expect(r.status).toBe(1);
      expect(existsSync(installed)).toBe(false);
      expect(r.stderr).toContain("it was not installed");
    }
  });

  it("records the commit and the sha256 that the macOS job fetches", () => {
    const workflow = readFileSync(join(ROOT, ".github/workflows/voice-launcher.yml"), "utf8");
    for (const name of ["SILERO_COMMIT", "SILERO_SHA256"]) {
      expect(pinned(name), name).toBeDefined();
      expect(workflow).toContain(`${name}: ${pinned(name)}\n`);
    }
  });
});

// The RUNBOOK's blocks for the speech-to-text program and its model, with
// stand-ins for build-stt.sh, curl and sudo.
describe("bob#356 — RUNBOOK step 3's speech-to-text program and model", () => {
  const runbook = readFileSync(RUNBOOK, "utf8");
  const blockFrom = (first: string) =>
    runbook
      .split("```sh\n")
      .find((part) => part.startsWith(first))
      ?.split("```")[0] ?? "exit 99";
  const PROGRAM = blockFrom("STT_BUILD=");
  const MODEL = blockFrom("STT_MODEL_COMMIT=");
  const pinned = (name: string) => new RegExp(`^${name}=([0-9a-f]+)$`, "m").exec(MODEL)?.[1];
  const COMMIT = "c".repeat(40);
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");

  /** Runs a block over an earlier install's three files. */
  function runBlock(block: string, status = 0) {
    const d = realpathSync(mkdtempSync(join(tmpdir(), "rv-stt-")));
    scratch.push(d);
    const bin = join(d, "bin");
    const stt = join(d, "stt");
    const sources = join(d, "repo/sidecar/reachy-voice");
    for (const dir of [bin, stt, sources]) mkdirSync(dir, { recursive: true });
    const files = ["reachy-stt", "reachy-stt.record", "ggml-small.en.bin"];
    for (const file of files) writeFileSync(join(stt, file), "earlier");
    writeFileSync(join(bin, "sudo"), SHIM);
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/bash\nout=\nwhile [ $# -gt 1 ]; do [ "$1" = -o ] && out=$2; shift; done\n` +
        `printf '%s\\n' "$1" > "$URL_FILE"\nprintf 'model' > "$out"\nexit ${status}\n`,
    );
    writeFileSync(
      join(sources, "build-stt.sh"),
      `#!/bin/bash\nprintf 'program' > "$1"\n` +
        `printf 'commit=${COMMIT}\\nsha256=${sha("program")}\\n'\nexit ${status}\n`,
    );
    for (const tool of [join(bin, "sudo"), join(bin, "curl"), join(sources, "build-stt.sh")]) {
      chmodSync(tool, 0o755);
    }
    const r = spawnSync("bash", ["-c", block], {
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        REPO: join(d, "repo"),
        STT_DIR: stt,
        TMPDIR: d,
        URL_FILE: join(d, "url"),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    const read = (file: string) => readFileSync(join(stt, file), "utf8");
    const mode = (file: string) => statSync(join(stt, file)).mode & 0o777;
    return { r, d, files: files.map(read), modes: files.map(mode) };
  }

  it("installs the built program with what the build printed as its record", () => {
    const { r, files, modes } = runBlock(PROGRAM);
    expect(r.status, r.stderr).toBe(0);
    const record = `commit=${COMMIT}\nsha256=${sha("program")}\n`;
    expect(files).toEqual(["program", record, "earlier"]);
    expect(modes.slice(0, 2)).toEqual([0o755, 0o644]);
    expect(r.stdout).toBe(record);
  });

  it("leaves the earlier program and record when the build fails", () => {
    const { r, files } = runBlock(PROGRAM, 1);
    expect(r.status).toBe(1);
    expect(files).toEqual(["earlier", "earlier", "earlier"]);
    expect(r.stderr).toContain("it was not installed");
  });

  it("installs the model it fetched by its commit when the sha256 is the recorded one", () => {
    const block = MODEL.replace(/^STT_MODEL_SHA256=.*$/m, `STT_MODEL_SHA256=${sha("model")}`);
    const { r, d, files, modes } = runBlock(block);
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(join(d, "url"), "utf8").trim()).toBe(
      `https://huggingface.co/ggerganov/whisper.cpp/resolve/${pinned("STT_MODEL_COMMIT")}/ggml-small.en.bin`,
    );
    expect(files).toEqual(["earlier", "earlier", "model"]);
    expect(modes[2]).toBe(0o644);
    expect(r.stdout).toContain(sha("model"));
  });

  it("leaves the earlier model when the sha256 differs or the fetch fails", () => {
    const block = MODEL.replace(/^STT_MODEL_SHA256=.*$/m, `STT_MODEL_SHA256=${sha("model")}`);
    for (const { r, files } of [runBlock(MODEL), runBlock(block, 22)]) {
      expect(r.status).toBe(1);
      expect(files).toEqual(["earlier", "earlier", "earlier"]);
      expect(r.stderr).toContain("it was not installed");
    }
  });

  it("names launch.py's paths and sha256, and the commit the macOS job fetches by", () => {
    const launch = readFileSync(join(ROOT, "sidecar/reachy-voice/launch.py"), "utf8");
    const constant = (name: string) => new RegExp(`^${name} = "([^"]+)"$`, "m").exec(launch)?.[1];
    const dir = /^STT_DIR=(.+)$/m.exec(runbook)?.[1];
    expect(constant("STT_PROGRAM")).toBe(`${dir}/reachy-stt`);
    expect(constant("STT_RECORD")).toBe(`${dir}/reachy-stt.record`);
    expect(constant("STT_MODEL")).toBe(`${dir}/ggml-small.en.bin`);
    expect(constant("STT_MODEL_SHA256")).toBe(pinned("STT_MODEL_SHA256") ?? "missing");
    const workflow = readFileSync(join(ROOT, ".github/workflows/voice-launcher.yml"), "utf8");
    expect(workflow).toContain(`MODEL_REVISION: ${pinned("STT_MODEL_COMMIT")}\n`);
  });
});

// Step 5's blocks from the render on, in zsh as the RUNBOOK says, with stand-ins
// for launch.py, launchctl and sudo; plutil is the real one. The stand-in
// launch.py fails for the arguments in the file `fails`. Its --check refuses with
// the text in `refusal` until the log has as many bootstrap calls as that text
// names jobs, and at least one; a bootstrap that failed is in the log too. After
// that, or from the start when `refusal` is empty, it refuses with the text in
// `last`, if there is one. The stand-in launchctl
// fails for a call with the text in `broken`.
describe.skipIf(process.platform !== "darwin")("bob#356 — RUNBOOK step 5's two jobs", () => {
  const LAUNCH = `
import json, os, sys
at = os.path.dirname(os.path.dirname(os.path.abspath(__file__))) + "/"
given = " ".join(sys.argv[1:])
if given == "--check":
    with open(at + "calls", "a+") as calls:
        calls.write("--check\\n")
        calls.seek(0)
        refusal = open(at + "refusal").read()
        if refusal and calls.read().count("bootstrap ") < max(1, refusal.count("dev.tps.")):
            sys.exit(refusal)
    last = open(at + "last").read()
    if last:
        sys.exit(last)
    print("green")
elif given == open(at + "fails").read():
    sys.exit("refused")
else:
    json.dump({"Label": "job " + given}, sys.stdout)
`;
  const runbook = readFileSync(RUNBOOK, "utf8");
  const blocks = runbook.split("```sh\n").map((part) => part.split("```")[0] ?? "");
  const names = runbook.match(/^(?:STT_)?PLIST=.*$/gm) ?? [];
  const one = (pattern: RegExp) => {
    const found = blocks.filter((block) => pattern.test(block));
    expect(found, String(pattern)).toHaveLength(1);
    return found[0];
  };
  const RENDER = /^JOBS=/;
  const BOOTSTRAP = /^check_jobs\(\) /;
  const TAKE_OUT = /^sudo launchctl bootout gui\/\$SIDECAR_UID\/dev\.tps\.reachy-stt /;
  const [VOICE, STT] = ["dev.tps.reachy-voice", "dev.tps.reachy-stt"];
  const notLoaded = (labels: string) =>
    `launch.py --check: LAUNCH_NOT_LOADED: ${labels} loaded in no domain; do RUNBOOK step 5`;

  /** An install with two earlier plists, and a shell for the blocks. */
  function step5({
    fails = "none",
    refusal = notLoaded(`${VOICE} and ${STT}`),
    last = "",
    broken = "none",
  }) {
    expect(names).toHaveLength(2);
    const d = realpathSync(mkdtempSync(join(tmpdir(), "rv-step5-")));
    scratch.push(d);
    const at = (path: string) => join(d, path);
    for (const dir of ["bin", "install", "state/run"]) mkdirSync(at(dir), { recursive: true });
    writeFileSync(at("bin/sudo"), SHIM);
    writeFileSync(
      at("bin/launchctl"),
      `#!/bin/bash\nprintf '%s\\n' "$*" >> "$CALLS"\ncase "$*" in *"$BROKEN"*) exit 5 ;; esac\n`,
    );
    for (const tool of ["bin/sudo", "bin/launchctl"]) chmodSync(at(tool), 0o755);
    writeFileSync(at("install/launch.py"), LAUNCH);
    writeFileSync(at("fails"), fails);
    writeFileSync(at("refusal"), refusal);
    writeFileSync(at("last"), last);
    writeFileSync(at("calls"), "");
    const plists = [VOICE, STT].map((label) => at(`install/${label}.plist`));
    for (const plist of plists) writeFileSync(plist, "earlier", { mode: 0o600 });
    const sh = (block: string) =>
      spawnSync("/bin/zsh", ["-f", "-c", `${names.join("\n")}\n${block}`], {
        env: {
          PATH: `${at("bin")}:/usr/bin:/bin`,
          INSTALL: at("install"),
          STATE: at("state"),
          SIDECAR_UID: "4242",
          CALLS: at("calls"),
          BROKEN: broken,
          TMPDIR: d,
        },
        encoding: "utf8",
        timeout: 30_000,
      });
    const calls = () => readFileSync(at("calls"), "utf8").trim().split("\n");
    return { at, plists, sh, calls };
  }

  it("installs both rendered plists, mode 0644", () => {
    const { plists, sh } = step5({});
    const r = sh(one(RENDER));
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(plists[0], "utf8")).toContain("<string>job </string>");
    expect(readFileSync(plists[1], "utf8")).toContain("<string>job --stt</string>");
    for (const plist of plists) expect(statSync(plist).mode & 0o777).toBe(0o644);
  });

  it.each([
    ["sidecar's", ""],
    ["speech-to-text job's", "--stt"],
  ])("installs neither when the %s render fails", (_, fails) => {
    const { plists, sh } = step5({ fails });
    const r = sh(one(RENDER));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("neither was installed");
    expect(plists.map((plist) => readFileSync(plist, "utf8"))).toEqual(["earlier", "earlier"]);
  });

  it.each([
    ["both jobs", `${VOICE} and ${STT}`, [0, 1]],
    ["the sidecar's job alone", VOICE, [0]],
    ["the speech-to-text job alone", STT, [1]],
  ])(
    "bootstraps %s when LAUNCH_NOT_LOADED names that, and runs --check again",
    (_, labels, named) => {
      const { plists, sh, calls } = step5({ refusal: notLoaded(labels) });
      const r = sh(one(BOOTSTRAP));
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe("green\n");
      expect(calls()).toEqual([
        "--check",
        ...named.map((i) => `bootstrap gui/4242 ${plists[i]}`),
        "--check",
      ]);
    },
  );

  it.each([
    ["the sidecar's", VOICE, 1],
    ["the speech-to-text", STT, 2],
  ])("stops with a failure when the bootstrap of %s job fails", (_, label, tried) => {
    const { plists, sh, calls } = step5({ broken: `${label}.plist` });
    const r = sh(one(BOOTSTRAP));
    expect(r.status).toBe(5);
    expect(r.stdout).toBe("");
    expect(calls()).toEqual([
      "--check",
      ...plists.slice(0, tried).map((plist) => `bootstrap gui/4242 ${plist}`),
    ]);
  });

  it("fails and prints the refusal when --check refuses after both bootstraps", () => {
    const last = "launch.py --check: LAUNCH_STT_SOCKET_MODE: x has mode 0666";
    const { plists, sh, calls } = step5({ last });
    const r = sh(one(BOOTSTRAP));
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe(`${last}\n`);
    expect(calls()).toEqual([
      "--check",
      ...plists.map((plist) => `bootstrap gui/4242 ${plist}`),
      "--check",
    ]);
  });

  it("loads nothing when --check is green already, and prints what it says", () => {
    const { sh, calls } = step5({ refusal: "" });
    const r = sh(one(BOOTSTRAP));
    expect([r.status, r.stdout, r.stderr]).toEqual([0, "green\n", ""]);
    expect(calls()).toEqual(["--check"]);
  });

  it("loads nothing when --check refuses with another code, and prints the refusal", () => {
    const refusal = "launch.py --check: LAUNCH_STT_SOCKET_PATH: x is a link";
    const { sh, calls } = step5({ refusal });
    const r = sh(one(BOOTSTRAP));
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`${refusal}\n`);
    expect(calls()).toEqual(["--check"]);
  });

  it.each([
    ["takes the speech-to-text job alone out again", "none", 0],
    ["leaves its plist and its socket when the bootout fails", "bootout", 5],
  ])("%s", (_, broken, status) => {
    const { at, sh, calls } = step5({ broken });
    writeFileSync(at("state/run/stt.sock"), "");
    writeFileSync(at("state/run/voice.sock"), "");
    const r = sh(one(TAKE_OUT));
    expect(r.status, r.stderr).toBe(status);
    expect(calls()).toEqual([`bootout gui/4242/${STT}`]);
    const left = status === 0 ? [] : [`${STT}.plist`, "stt.sock"];
    const files = [...readdirSync(at("install")), ...readdirSync(at("state/run"))];
    expect(files.sort()).toEqual([`${VOICE}.plist`, "launch.py", "voice.sock", ...left].sort());
  });
});
