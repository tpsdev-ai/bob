// bob#356 round 3 — [P7]'s trust rules, on fixture trees. On the release host
// P7 checks the pinned /usr/bin/python3, what it resolves to (as reported
// through sudo), the installed proof and sidecar files, the Piper directory and
// the deployment record along their FULL path chains: every component
// root-owned, not group- or other-writable, with no write-granting ACL entry.
// Here a fixture tree stands in (its owner plays root via the `owners` seam,
// and the walk starts at the fixture via `from`), and each rule is shown to
// refuse what it must.
import { afterAll, describe, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import {
  ACL_UNCHECKED,
  changedInstalledFiles,
  INSTALLED_FILES,
  launchFileProblems,
  pinnedPiperVersion,
  pinnedPortAudio,
  pinnedWakeWord,
  piperInstallProblems,
  readDeploymentRecord,
  releaseTrustProblems,
  writeGrantingAcls,
} from "../../../scripts/check-reachy-isolation.mjs";

const DARWIN = process.platform === "darwin";
const ME = process.getuid?.() ?? -1;
// The pinned wheel set, as piper-requirements.txt names it.
const PINNED: Array<[string, string]> = [
  ["piper-tts", "1.8.0"],
  ["sounddevice", "0.5.6"],
  ["cffi", "2.0.0"],
  ["coloredlogs", "15.0.1"],
  ["flatbuffers", "25.12.19"],
  ["humanfriendly", "10.0"],
  ["mpmath", "1.3.0"],
  ["numpy", "2.0.2"],
  ["onnxruntime", "1.19.2"],
  ["packaging", "26.3"],
  ["pathvalidate", "3.3.1"],
  ["protobuf", "6.33.6"],
  ["pycparser", "2.23"],
  ["pymicro-features", "2.0.2"],
  ["pymicro-wakeword", "2.5.0"],
  ["sympy", "1.14.0"],
];
// The PortAudio library the fixture's sounddevice bundles, and its pin.
const PORTAUDIO = "_sounddevice_data/portaudio-binaries/libportaudio.dylib";
const PORTAUDIO_BYTES = "fixture portaudio\n";
// The two files the fixture's pymicro-wakeword bundles, and their pins.
const WAKE_LIBRARY = "pymicro_wakeword/lib/libtensorflowlite_c.dylib";
const WAKE_MODEL = "pymicro_wakeword/models/hey_jarvis.tflite";
const WAKE_FILES: Array<[string, string]> = [
  [WAKE_LIBRARY, "fixture tensorflow lite\n"],
  [WAKE_MODEL, "fixture wake word model\n"],
];
const scratch: string[] = [];
afterAll(() => {
  for (const d of scratch) {
    if (DARWIN) {
      try {
        execFileSync("/bin/chmod", ["-R", "-N", d], { stdio: "ignore" });
      } catch {}
    }
    rmSync(d, { recursive: true, force: true });
  }
});

/** One installed distribution, as `pip install --target` leaves it: the files,
 *  a METADATA header, and a RECORD of sha256 hashes in base64url. pip writes
 *  RECORD through Python's csv module, so its line ending is CRLF; `eol`
 *  picks LF for the test that covers that ending. */
function installDistribution(f: string, name: string, version: string, eol = "\r\n") {
  const lib = join(f, "piper", "lib");
  const module = name.replace(/-/g, "_");
  const distInfo = `${module}-${version}.dist-info`;
  for (const d of [join(lib, module), join(lib, distInfo)]) {
    mkdirSync(d, { recursive: true, mode: 0o755 });
    chmodSync(d, 0o755);
  }
  const files = new Map<string, string>([
    [`${module}/__init__.py`, `# ${name} ${version}\n`],
    [`${distInfo}/METADATA`, `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`],
    [`${distInfo}/WHEEL`, "Wheel-Version: 1.0\n"],
  ]);
  const record: string[] = [];
  for (const [rel, body] of files) {
    writeFileSync(join(lib, rel), body);
    chmodSync(join(lib, rel), 0o644);
    const digest = createHash("sha256").update(body).digest("base64url");
    record.push(`${rel},sha256=${digest},${Buffer.byteLength(body)}`);
  }
  const recordPath = join(distInfo, "RECORD");
  writeFileSync(join(lib, recordPath), `${record.join(eol)}${eol}${recordPath},,${eol}`);
  chmodSync(join(lib, recordPath), 0o644);
}

/** The RECORD lines a `--target` install of the numpy 2.0.2 wheel leaves for
 *  the .pyc pip recompiles: the wheel's hashed line and pip's hashless one.
 *  `hashlessFirst` picks the order. The file on disk is the recompiled one. */
function installRecompiledBytecode(f: string, hashlessFirst: boolean) {
  const rel = "numpy/distutils/__pycache__/conv_template.cpython-39.pyc";
  mkdirSync(join(f, "piper/lib", dirname(rel)), { recursive: true, mode: 0o755 });
  writeFileSync(join(f, "piper/lib", rel), "recompiled bytecode\n");
  const hashed = `${rel},sha256=Fg-ISft5iXtE3zLEg8La579iR6l-Vm_Uq8EEjqbWm8Y,8325`;
  const hashless = `${rel},,`;
  const lines = hashlessFirst ? [hashless, hashed] : [hashed, hashless];
  appendFileSync(join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"), `${lines.join("\r\n")}\r\n`);
}

/** A clean release-host stand-in: every directory 0755, every file 0644/0755. */
function fixture() {
  const f = realpathSync(mkdtempSync(join(tmpdir(), "rv-trust-")));
  scratch.push(f);
  chmodSync(f, 0o755);
  const file = (p: string, mode = 0o644, body = "x") => {
    mkdirSync(dirname(p), { recursive: true, mode: 0o755 });
    writeFileSync(p, body);
    chmodSync(p, mode);
  };
  file(join(f, "usr/bin/python3"), 0o755);
  file(join(f, "base/bin/python3.9"), 0o755);
  file(join(f, "base/lib/python3.9/os.py"));
  file(join(f, "base/Resources/Python"), 0o755); // in the base tree, on no sys.path entry
  mkdirSync(join(f, "base/lib/python3.9/site-packages"), { mode: 0o755 });
  mkdirSync(join(f, "clt/usr/bin"), { recursive: true, mode: 0o755 });
  symlinkSync("../../../base/bin/python3.9", join(f, "clt/usr/bin/python3"));
  for (const n of INSTALLED_FILES) file(join(f, "install", n));
  file(join(f, "piper/piper"), 0o755);
  file(join(f, "source/piper-entry.py"));
  file(join(f, "state/agent-user"), 0o644, "bob\n");
  for (const [name, version] of PINNED) installDistribution(f, name, version);
  file(join(f, "piper/lib", PORTAUDIO), 0o644, PORTAUDIO_BYTES);
  file(
    join(f, "source/portaudio.sha256"),
    0o644,
    `${createHash("sha256").update(PORTAUDIO_BYTES).digest("hex")}  ${PORTAUDIO}\n`,
  );
  for (const [rel, body] of WAKE_FILES) file(join(f, "piper/lib", rel), 0o644, body);
  file(
    join(f, "source/wakeword.sha256"),
    0o644,
    WAKE_FILES.map(
      ([rel, body]) => `${createHash("sha256").update(body).digest("hex")}  ${rel}\n`,
    ).join(""),
  );
  // mkdir's mode is masked by umask: set every directory explicitly
  for (const d of [
    "usr",
    "usr/bin",
    "base",
    "base/bin",
    "base/lib",
    "base/lib/python3.9",
    "base/lib/python3.9/site-packages",
    "base/Resources",
    "clt",
    "clt/usr",
    "clt/usr/bin",
    "install",
    "piper",
    "piper/lib",
    "source",
    "state",
  ]) {
    chmodSync(join(f, d), 0o755);
  }
  const interp = {
    executable: join(f, "clt/usr/bin/python3"),
    real: join(f, "base/bin/python3.9"),
    base: join(f, "base"),
    prefix: join(f, "base"),
    isolated: 1,
    path: [
      join(f, "base/lib/python39.zip"), // missing, inside the base tree
      join(f, "base/lib/python3.9"),
      join(f, "base/lib/python3.9/site-packages"),
    ],
  };
  const args = {
    interp,
    installDir: join(f, "install"),
    installedFiles: INSTALLED_FILES,
    piperDir: join(f, "piper"),
    record: join(f, "state/agent-user"),
    pinnedPython: join(f, "usr/bin/python3"),
    xcodeSelectLink: null,
    developerDir: null,
    owners: [0, ME],
    from: f,
  };
  return { f, interp, args };
}

/** The findings, without the fail-closed line non-macOS hosts always add. */
const real = (problems: string[]) => problems.filter((p) => p !== ACL_UNCHECKED);
const addAcl = (path: string, entry: string) =>
  execFileSync("/bin/chmod", ["+a", entry, path], { stdio: "ignore" });
const myName = () => execFileSync("/usr/bin/id", ["-un"], { encoding: "utf8" }).trim();

describe("bob#356 [P7] — the release host's trusted paths, on fixture trees", () => {
  it("the real proof command reports an isolated interpreter despite PYTHONPATH", () => {
    const { f } = fixture();
    const tool = join(import.meta.dirname, "../../../sidecar/reachy-voice/proof.py");
    const r = spawnSync(DARWIN ? "/usr/bin/python3" : "python3", ["-I", tool, "interp"], {
      encoding: "utf8",
      env: { ...process.env, PYTHONPATH: f, PYTHONHOME: f },
    });
    expect(r.status, r.stderr).toBe(0);
    const interp = JSON.parse(r.stdout);
    expect(interp.isolated).toBe(1);
    expect(interp.path).not.toContain(f);
    expect(interp.path).not.toContain(dirname(tool));
    expect(realpathSync(interp.executable)).toBe(interp.real);
  });

  it("a clean tree is trusted (and off macOS the ACL check fails closed)", () => {
    const { args } = fixture();
    const problems = releaseTrustProblems(args);
    expect(real(problems)).toEqual([]);
    if (!DARWIN) expect(problems).toContain(ACL_UNCHECKED);
  });

  it("an interpreter with an untrusted owner is refused", () => {
    const { f, args } = fixture();
    const problems = releaseTrustProblems({ ...args, owners: [ME + 1] });
    expect(problems).toContain(`${f}/base/bin/python3.9 is not root-owned (uid ${ME})`);
    expect(problems).toContain(`${f}/usr/bin/python3 is not root-owned (uid ${ME})`);
    // and every entry of the base tree, not only the chains
    expect(problems).toContain(`${f}/base/Resources/Python is not root-owned (uid ${ME})`);
  });

  it("an installed file with other bytes than the checkout's is refused: the ears, the microphone, the speech-to-text profile", () => {
    const install = join(fixture().f, "install");
    const source = join(import.meta.dirname, "../../../sidecar/reachy-voice");
    for (const file of INSTALLED_FILES) copyFileSync(join(source, file), join(install, file));
    expect(changedInstalledFiles(install)).toEqual([]);
    for (const file of ["ears.py", "microphone.py", "reachy-stt.sb"]) {
      appendFileSync(join(install, file), "\n");
      expect(changedInstalledFiles(install)).toEqual([file]);
      copyFileSync(join(source, file), join(install, file));
    }
  });

  it("a launch file of either job, or the microphone's record when there is one, is refused when its group can write it or its folder, when it has another owner or an ACL that lets others write, and when it is a folder or a link to nothing", () => {
    const f = realpathSync(mkdtempSync(join(tmpdir(), "rv-launch-")));
    scratch.push(f);
    for (const folder of [".", "reachy-voice", "stt"]) {
      mkdirSync(join(f, folder), { recursive: true });
      chmodSync(join(f, folder), 0o755);
    }
    const files = [
      "reachy-voice/dev.tps.reachy-voice.plist",
      "voice-launcher",
      "reachy-voice/voice-launcher.record",
      "reachy-voice/dev.tps.reachy-stt.plist",
      "stt/reachy-stt",
      "stt/reachy-stt.record",
      "stt/ggml-small.en.bin",
    ];
    for (const file of files) writeFileSync(join(f, file), "x", { mode: 0o644 });
    const problems = (owner = ME) =>
      real(launchFileProblems({ root: f, owners: [owner], from: f }));
    expect(problems()).toEqual([]);
    for (const path of [...files, "reachy-voice", "stt"]) {
      chmodSync(join(f, path), 0o775);
      expect(problems()).toEqual([`${f}/${path} is writable by group or other`]);
      chmodSync(join(f, path), 0o755);
    }
    for (const file of files)
      expect(problems(ME + 1)).toContain(`${f}/${file} is not root-owned (uid ${ME})`);
    // The microphone's record is looked at when it is there.
    const record = join(f, "reachy-voice/microphone.record");
    writeFileSync(record, "x", { mode: 0o644 });
    expect(problems()).toEqual([]);
    chmodSync(record, 0o664);
    expect(problems()).toEqual([`${record} is writable by group or other`]);
    chmodSync(record, 0o644);
    expect(problems(ME + 1)).toContain(`${record} is not root-owned (uid ${ME})`);
    if (DARWIN) {
      addAcl(record, "group:everyone allow write");
      const [found, ...more] = problems();
      expect(found).toStartWith(`${record}: a write-granting ACL entry (`);
      expect(more).toEqual([]);
    }
    rmSync(record);
    symlinkSync("nothing", record);
    expect(problems()).toContain(`${record} is a dangling symlink`);
    rmSync(record);
    rmSync(join(f, "stt/reachy-stt"));
    mkdirSync(join(f, "stt/reachy-stt"), { mode: 0o755 });
    expect(problems()).toEqual([`${f}/stt/reachy-stt is not a regular file`]);
  });

  it("a GROUP-WRITABLE parent anywhere is refused: the stdlib tree, the install directory, Piper, the record", () => {
    const { f, args } = fixture();
    chmodSync(join(f, "base/lib"), 0o775);
    chmodSync(join(f, "install"), 0o775);
    chmodSync(join(f, "piper/piper"), 0o775);
    chmodSync(join(f, "state"), 0o775);
    chmodSync(join(f, "install/proof.py"), 0o664); // the installed proof command itself
    const problems = releaseTrustProblems(args);
    expect(problems).toContain(`${f}/base/lib is writable by group or other`);
    expect(problems).toContain(`${f}/install is writable by group or other`);
    expect(problems).toContain(`${f}/piper/piper is writable by group or other`);
    expect(problems).toContain(`${f}/state is writable by group or other`);
    expect(problems).toContain(`${f}/install/proof.py is writable by group or other`);
  });

  it("a writable ancestor above otherwise protected install files is refused", () => {
    const { f, args } = fixture();
    chmodSync(f, 0o777);
    expect(releaseTrustProblems(args)).toContain(`${f} is writable by group or other`);
  });

  it("a deep FILE in the base tree that is other-writable is refused (the whole tree is walked)", () => {
    const { f, args } = fixture();
    chmodSync(join(f, "base/lib/python3.9/os.py"), 0o646);
    chmodSync(join(f, "base/Resources/Python"), 0o757);
    const problems = releaseTrustProblems(args);
    expect(problems).toContain(`${f}/base/lib/python3.9/os.py is writable by group or other`);
    expect(problems).toContain(`${f}/base/Resources/Python is writable by group or other`);
  });

  it("a WRITE ACL on a parent, or deep in the stdlib tree, is refused", () => {
    const { f, args } = fixture();
    if (!DARWIN) {
      expect(releaseTrustProblems(args)).toContain(ACL_UNCHECKED);
      return;
    }
    addAcl(join(f, "install"), `user:${myName()} allow add_file,delete_child`);
    addAcl(join(f, "base/lib/python3.9/os.py"), "group:everyone allow write");
    writeFileSync(join(f, "external.py"), "x");
    chmodSync(join(f, "external.py"), 0o644);
    symlinkSync(join(f, "external.py"), join(f, "base/external.py"));
    addAcl(join(f, "external.py"), "group:everyone allow append");
    addAcl(join(f, "piper"), "group:everyone deny delete"); // a DENY entry is fine
    const problems = releaseTrustProblems(args);
    expect(
      problems.some(
        (p) =>
          p.startsWith(`${f}/install: a write-granting ACL entry (`) &&
          p.endsWith(" allow add_file,delete_child)"),
      ),
    ).toBe(true);
    expect(problems.some((p) => p.endsWith(" allow write)"))).toBe(true);
    expect(
      problems.some((p) => p.startsWith(`${f}/external.py:`) && p.endsWith(" allow append)")),
    ).toBe(true);
    expect(problems.some((p) => p.includes("deny"))).toBe(false);
  });

  it("a symlinked interpreter is checked at its TARGET: a target in a writable directory is refused", () => {
    const { f, args } = fixture();
    mkdirSync(join(f, "drop"), { mode: 0o755 });
    chmodSync(join(f, "drop"), 0o777);
    writeFileSync(join(f, "drop/python3"), "x");
    chmodSync(join(f, "drop/python3"), 0o755);
    rmSync(join(f, "clt/usr/bin/python3"));
    symlinkSync(join(f, "drop/python3"), join(f, "clt/usr/bin/python3"));
    expect(releaseTrustProblems(args)).toContain(`${f}/drop is writable by group or other`);
  });

  it("a symlink INSIDE the base tree is checked at its target outside it", () => {
    const { f, args } = fixture();
    mkdirSync(join(f, "drop"), { mode: 0o755 });
    chmodSync(join(f, "drop"), 0o777);
    writeFileSync(join(f, "drop/evil.py"), "x");
    chmodSync(join(f, "drop/evil.py"), 0o644);
    symlinkSync(join(f, "drop/evil.py"), join(f, "base/lib/python3.9/evil.py"));
    expect(releaseTrustProblems(args)).toContain(`${f}/drop is writable by group or other`);
  });

  it("intermediate symlink targets retain their writable ancestors", () => {
    const { f, args } = fixture();
    mkdirSync(join(f, "drop"), { mode: 0o777 });
    chmodSync(join(f, "drop"), 0o777);
    symlinkSync(join(f, "base/bin/python3.9"), join(f, "drop/bridge"));
    rmSync(join(f, "clt/usr/bin/python3"));
    symlinkSync(join(f, "drop/bridge"), join(f, "clt/usr/bin/python3"));
    expect(releaseTrustProblems(args)).toContain(`${f}/drop is writable by group or other`);
  });

  it("external directory symlink cycles terminate and check both trees", () => {
    const { f, args } = fixture();
    mkdirSync(join(f, "external"), { mode: 0o755 });
    chmodSync(join(f, "external"), 0o755);
    symlinkSync(join(f, "external"), join(f, "base/external"));
    symlinkSync(join(f, "base"), join(f, "external/back"));
    writeFileSync(join(f, "external/evil.py"), "x");
    chmodSync(join(f, "external/evil.py"), 0o666);
    expect(releaseTrustProblems(args)).toContain(
      `${f}/external/evil.py is writable by group or other`,
    );
  });

  it("the selected interpreter chain and execution prefix are checked independently of base", () => {
    const { f, args, interp } = fixture();
    chmodSync(join(f, "clt/usr/bin"), 0o775);
    chmodSync(join(f, "piper/piper"), 0o777);
    const problems = releaseTrustProblems({
      ...args,
      developerDir: join(f, "clt"),
      piperDir: null,
      interp: { ...interp, prefix: join(f, "piper") },
    });
    expect(problems).toContain(`${f}/clt/usr/bin is writable by group or other`);
    expect(problems).toContain(`${f}/piper/piper is writable by group or other`);
  });

  it("an interpreter report naming another executable is refused", () => {
    const { f, args, interp } = fixture();
    expect(
      releaseTrustProblems({
        ...args,
        developerDir: join(f, "clt"),
        interp: { ...interp, real: join(f, "usr/bin/python3") },
      }),
    ).toContain("the proof interpreter differs from the selected Command Line Tools interpreter");
  });

  it("an interpreter directory and a base-prefix regular file are refused", () => {
    const { f, args, interp } = fixture();
    const problems = releaseTrustProblems({
      ...args,
      pinnedPython: join(f, "usr/bin"),
      interp: { ...interp, real: join(f, "base/bin"), base: join(f, "base/Resources/Python") },
    });
    expect(problems).toContain(`${f}/usr/bin is not a regular file`);
    expect(problems).toContain(`${f}/base/bin is not a regular file`);
    expect(problems).toContain(`${f}/base/Resources/Python is not a directory`);
  });

  it("a MISSING sys.path entry outside the base tree is checked at its nearest ancestor", () => {
    const { f, args, interp } = fixture();
    mkdirSync(join(f, "scratch"), { mode: 0o755 });
    chmodSync(join(f, "scratch"), 0o777); // anyone could create the entry later
    const problems = releaseTrustProblems({
      ...args,
      interp: { ...interp, path: [...interp.path, join(f, "scratch/later/lib")] },
    });
    expect(problems).toContain(`${f}/scratch is writable by group or other`);
  });

  it("an interpreter that did not run isolated (-I) is refused", () => {
    const { args, interp } = fixture();
    expect(releaseTrustProblems({ ...args, interp: { ...interp, isolated: 0 } })).toContain(
      "the proof interpreter did not run isolated (-I)",
    );
  });

  it("an installed proof file that is not a regular file is refused", () => {
    const { f, args } = fixture();
    rmSync(join(f, "install/proof.py"));
    mkdirSync(join(f, "install/proof.py"), { mode: 0o755 });
    chmodSync(join(f, "install/proof.py"), 0o755);
    expect(releaseTrustProblems(args)).toContain(`${f}/install/proof.py is not a regular file`);
  });

  it("the deployment record applies the same chain rule: a write ACL or a group-writable parent is untrusted", () => {
    const { f } = fixture();
    const record = join(f, "state/agent-user");
    const seams = { owners: [0, ME], from: f };
    if (DARWIN) expect(readDeploymentRecord(record, seams)).toEqual({ user: "bob" });
    chmodSync(join(f, "state"), 0o775);
    expect(readDeploymentRecord(record, seams).reason).toContain(
      `${f}/state is writable by group or other, so the deployment record is untrusted`,
    );
    chmodSync(join(f, "state"), 0o755);
    if (DARWIN) {
      addAcl(join(f, "state"), `user:${myName()} allow add_file`);
      expect(readDeploymentRecord(record, seams).reason).toContain("a write-granting ACL entry");
    }
  });

  it("a deployment-record FIFO with no writer is promptly refused as not a regular file", () => {
    const f = mkdtempSync(join(tmpdir(), "rv-record-fifo-"));
    scratch.push(f);
    const record = join(f, "agent-user");
    execFileSync("mkfifo", [record], { timeout: 2_000 });
    const reader = new URL("../../../scripts/check-reachy-isolation.mjs", import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readDeploymentRecord } from ${JSON.stringify(reader)};
console.log(JSON.stringify(readDeploymentRecord(process.argv[1])));`,
        record,
      ],
      { encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL" },
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      reason: `the deployment record ${record} is not a regular file`,
    });
  });

  it.skipIf(!DARWIN).each(["file", "symlink", "directory"])(
    "the deployment record refuses a replacement %s between open and the final path check",
    (kind) => {
      const { f } = fixture();
      const record = join(f, "state/agent-user");
      const replacement = join(f, "state/replacement");
      const seams = { owners: [0, ME], from: f };
      expect(readDeploymentRecord(record, seams)).toEqual({ user: "bob" });
      writeFileSync(join(f, "state/other-user"), "other\n", { mode: 0o644 });
      if (kind === "file") {
        writeFileSync(replacement, "other\n", { mode: 0o644 });
      } else if (kind === "symlink") {
        symlinkSync("other-user", replacement);
      } else {
        mkdirSync(replacement, { mode: 0o755 });
      }
      seams.owners[Symbol.iterator] = function* () {
        renameSync(record, join(f, "state/original"));
        renameSync(replacement, record);
        yield 0;
        yield ME;
        return undefined;
      };
      const result = readDeploymentRecord(record, seams);
      expect(result).toEqual({
        reason:
          kind === "symlink"
            ? `${record} (on the deployment record's path) is a symlink`
            : `the deployment record ${record} ${
                kind === "file" ? "changed while checked" : "is not a regular file"
              }`,
      });
    },
  );

  it("writeGrantingAcls reads only ALLOW entries that grant a write permission", () => {
    const ls = [
      "drwxr-xr-x+ 3 root  wheel  96 Oct 13 19:51 /x",
      " 0: group:everyone deny delete",
      " 1: user:bob allow read,execute",
      " 2: user:bob allow add_file,file_inherit",
      " 3: group:staff inherited allow write",
      " 4: user:eve allow writesecurity",
      " 5: user:Full Name allow write",
      " 6: unrecognized",
    ].join("\n");
    expect(writeGrantingAcls(ls)).toEqual([
      "user:bob allow add_file",
      "group:staff allow write",
      "user:eve allow writesecurity",
      "user:Full Name allow write",
      "unrecognized ACL entry",
    ]);
  });
});

describe("bob#356 [P7] — the installed Piper entry and its pinned version", () => {
  const args = (f: string) => ({
    piperDir: join(f, "piper"),
    entrySource: join(f, "source/piper-entry.py"),
    portaudioRecord: join(f, "source/portaudio.sha256"),
    wakewordRecord: join(f, "source/wakeword.sha256"),
    owners: [0, ME],
  });

  it("the reviewed entry script and the pinned distribution pass", () => {
    const { f } = fixture();
    expect(piperInstallProblems(args(f))).toEqual([]);
    expect(pinnedPiperVersion()).toBe("1.8.0");
  });

  it("the shipped PortAudio pin names the library sounddevice 0.5.6's wheel bundles, by sha256", () => {
    expect(pinnedPortAudio()).toEqual({
      sha256: "f48bedb7f4f79c0ca050776afe943458555db7341e0dae00511d109ccde907c0",
      path: PORTAUDIO,
    });
  });

  it("a PortAudio library that differs from its pin is refused", () => {
    const { f } = fixture();
    writeFileSync(join(f, "piper/lib", PORTAUDIO), "another library\n");
    expect(piperInstallProblems(args(f))).toEqual([
      `${f}/piper/lib/${PORTAUDIO} does not match the sha256 in ${f}/source/portaudio.sha256`,
    ]);
  });

  it("a missing PortAudio library, or one that resolves outside lib, is refused", () => {
    const { f } = fixture();
    const library = join(f, "piper/lib", PORTAUDIO);
    rmSync(library);
    expect(piperInstallProblems(args(f))).toEqual([`${library} cannot be read`]);
    writeFileSync(join(f, "outside.dylib"), PORTAUDIO_BYTES);
    symlinkSync(join(f, "outside.dylib"), library);
    expect(piperInstallProblems(args(f))).toEqual([
      `${library} resolves outside ${f}/piper/lib (${f}/outside.dylib)`,
    ]);
  });

  it.each([
    ["missing", null],
    ["two spaces missing", `${"ab".repeat(32)} x.dylib\n`],
    ["a path climbing out of lib", `${"ab".repeat(32)}  ../x.dylib\n`],
    ["an absolute path", `${"ab".repeat(32)}  /x.dylib\n`],
    ["two lines", `${"ab".repeat(32)}  x.dylib\n${"cd".repeat(32)}  y.dylib\n`],
  ])("a PortAudio pin that is %s cannot be read, and is refused", (_, body) => {
    const { f } = fixture();
    const pin = join(f, "source/portaudio.sha256");
    rmSync(pin);
    if (body !== null) writeFileSync(pin, body);
    expect(piperInstallProblems(args(f))).toEqual([`the PortAudio pin cannot be read from ${pin}`]);
  });

  it("the shipped wake word pins name the library and the model in pymicro-wakeword 2.5.0's wheel, by sha256", () => {
    expect(pinnedWakeWord()).toEqual([
      {
        sha256: "e77597b3710e43f58f1c37a9c8979a82901ed9f3a11de71e95f2154a4c9ce6d7",
        path: WAKE_LIBRARY,
      },
      {
        sha256: "21a7976add39ee24ec96c63d96b7aaa18e24d1d9824b963e451da8feb4b78b77",
        path: WAKE_MODEL,
      },
    ]);
  });

  it.each(WAKE_FILES)(
    "%s that differs from its pin, is missing, or resolves outside lib is refused",
    (rel, body) => {
      const { f } = fixture();
      const installed = join(f, "piper/lib", rel);
      writeFileSync(installed, "other bytes\n");
      expect(piperInstallProblems(args(f))).toEqual([
        `${installed} does not match the sha256 in ${f}/source/wakeword.sha256`,
      ]);
      rmSync(installed);
      expect(piperInstallProblems(args(f))).toEqual([`${installed} cannot be read`]);
      writeFileSync(join(f, "outside"), body);
      symlinkSync(join(f, "outside"), installed);
      expect(piperInstallProblems(args(f))).toEqual([
        `${installed} resolves outside ${f}/piper/lib (${f}/outside)`,
      ]);
    },
  );

  // Every hash in these records is the installed file's own.
  const line = (rel: string, body: string) =>
    `${createHash("sha256").update(body).digest("hex")}  ${rel}\n`;
  const [library = "", model = ""] = WAKE_FILES.map(([rel, body]) => line(rel, body));
  const other = line(PORTAUDIO, PORTAUDIO_BYTES);
  it.each([
    ["is missing", null],
    ["lacks the model's line", library],
    ["lacks the library's line", model],
    ["has a broken line", library + model.replace("  ", " ")],
    ["has the same line twice", library + library],
    ["names another path for the model", library + other],
    ["names another path for the library", other + model],
    ["has both lines and one of them again", library + model + model],
    ["has a third line", library + model + other],
  ])("a wakeword.sha256 that %s is refused", (_, body) => {
    const { f } = fixture();
    const pin = join(f, "source/wakeword.sha256");
    rmSync(pin);
    if (body !== null) writeFileSync(pin, body);
    expect(piperInstallProblems(args(f))).toEqual([
      `the wake word pins cannot be read from ${pin}`,
    ]);
  });

  it("an entry that differs from the reviewed script is refused", () => {
    const { f } = fixture();
    writeFileSync(join(f, "piper/piper"), "other");
    expect(piperInstallProblems(args(f))).toContain(
      `${f}/piper/piper is not byte-identical to ${f}/source/piper-entry.py`,
    );
  });

  it("an entry that is not root-owned is refused", () => {
    const { f } = fixture();
    expect(piperInstallProblems({ ...args(f), owners: [ME + 1] })).toContain(
      `${f}/piper/piper is not root-owned (uid ${ME})`,
    );
  });

  it("a distribution that is not the pinned version is refused", () => {
    const { f } = fixture();
    writeFileSync(
      join(f, "piper/lib/piper_tts-1.8.0.dist-info/METADATA"),
      "Name: piper-tts\nVersion: 1.7.0\n",
    );
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      "the installed piper-tts 1.7.0 is not the pinned 1.8.0",
    );
  });

  it("an installed file that differs from its RECORD hash is refused", () => {
    const { f } = fixture();
    writeFileSync(join(f, "piper/lib/piper_tts/__init__.py"), "tampered\n");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/piper_tts/__init__.py does not match the hash in ` +
        `${f}/piper/lib/piper_tts-1.8.0.dist-info/RECORD`,
    );
  });

  it("a RECORD entry whose path resolves through a symlink outside lib is refused", () => {
    const { f } = fixture();
    const outside = join(f, "outside.py");
    const body = "outside\n";
    writeFileSync(outside, body);
    const rel = "numpy/escape.py";
    symlinkSync(outside, join(f, "piper/lib", rel));
    appendFileSync(
      join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"),
      `${rel},sha256=${createHash("sha256").update(body).digest("base64url")},${Buffer.byteLength(body)}\r\n`,
    );
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/${rel} resolves outside ${f}/piper/lib`,
    );
  });

  it("a hashless .pyc symlink outside lib is not accepted as generated bytecode", () => {
    const { f } = fixture();
    const outside = join(f, "outside.pyc");
    writeFileSync(outside, "outside bytecode\n");
    const rel = "numpy/__pycache__/escape.cpython-39.pyc";
    mkdirSync(join(f, "piper/lib", dirname(rel)), { recursive: true, mode: 0o755 });
    symlinkSync(outside, join(f, "piper/lib", rel));
    appendFileSync(join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"), `${rel},,\r\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/${rel} resolves outside ${f}/piper/lib`,
    );
  });

  it("the distribution's own RECORD line is refused when its real path resolves outside lib", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const outside = join(f, "outside-RECORD");
    renameSync(record, outside);
    symlinkSync(outside, record);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} resolves outside ${f}/piper/lib`,
    );
  });

  it("a RECORD with no line for its own path is refused when its real path resolves outside lib", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const outside = join(f, "outside-RECORD");
    const body = "# numpy 2.0.2\n";
    const digest = createHash("sha256").update(body).digest("base64url");
    writeFileSync(outside, `numpy/__init__.py,sha256=${digest},${Buffer.byteLength(body)}\r\n`);
    rmSync(record);
    symlinkSync(outside, record);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} resolves outside ${f}/piper/lib`,
    );
  });

  it("a RECORD with no line for its own path is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const body = "# numpy 2.0.2\n";
    const digest = createHash("sha256").update(body).digest("base64url");
    writeFileSync(record, `numpy/__init__.py,sha256=${digest},${Buffer.byteLength(body)}\r\n`);
    expect(piperInstallProblems(args(f))).toEqual([`${record} has no line for its own path`]);
  });

  it("a hashless bytecode line exempts only its own path from the hash comparison", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const source = join(f, "piper/lib/numpy/__init__.py");
    writeFileSync(source, "tampered\n");
    const rel = "numpy/__pycache__/__init__.cpython-39.pyc";
    mkdirSync(join(f, "piper/lib", dirname(rel)), { recursive: true, mode: 0o755 });
    symlinkSync(source, join(f, "piper/lib", rel));
    appendFileSync(record, `${rel},,\r\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${source} does not match the hash in ${record}`,
    );
  });

  it("a RECORD entry whose path resolves inside lib still passes", () => {
    const { f } = fixture();
    const rel = "numpy/extra.py";
    const body = "extra\n";
    writeFileSync(join(f, "piper/lib", rel), body);
    appendFileSync(
      join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"),
      `${rel},sha256=${createHash("sha256").update(body).digest("base64url")},${Buffer.byteLength(body)}\r\n`,
    );
    expect(piperInstallProblems(args(f))).toEqual([]);
  });

  it("a relative piper dir still reports a tampered hashed file", () => {
    const { f } = fixture();
    writeFileSync(join(f, "piper/lib/piper_tts/__init__.py"), "tampered\n");
    const piperDir = relative(process.cwd(), join(f, "piper"));
    expect(isAbsolute(piperDir)).toBe(false);
    expect(piperInstallProblems({ ...args(f), piperDir }).join("\n")).toContain(
      `${f}/piper/lib/piper_tts/__init__.py does not match the hash in ` +
        `${f}/piper/lib/piper_tts-1.8.0.dist-info/RECORD`,
    );
    const { f: clean } = fixture();
    expect(
      piperInstallProblems({
        ...args(clean),
        piperDir: relative(process.cwd(), join(clean, "piper")),
      }),
    ).toEqual([]);
  });

  it("a distribution outside the pinned set is refused", () => {
    const { f } = fixture();
    installDistribution(f, "six", "1.16.0");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib holds six 1.16.0, which is not pinned`,
    );
  });

  it("bytecode pip recompiled at install is not hash-checked, whichever line comes first", () => {
    for (const hashlessFirst of [true, false]) {
      const { f } = fixture();
      installRecompiledBytecode(f, hashlessFirst);
      expect(piperInstallProblems(args(f))).toEqual([]);
    }
  });

  it("an installed file listed only with a hash is still checked", () => {
    const { f } = fixture();
    const rel = "numpy/distutils/conv_template.py";
    mkdirSync(join(f, "piper/lib", dirname(rel)), { recursive: true, mode: 0o755 });
    writeFileSync(join(f, "piper/lib", rel), "tampered\n");
    appendFileSync(
      join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"),
      `${rel},sha256=Fg-ISft5iXtE3zLEg8La579iR6l-Vm_Uq8EEjqbWm8Y,8325\n`,
    );
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/${rel} does not match the hash in ` +
        `${f}/piper/lib/numpy-2.0.2.dist-info/RECORD`,
    );
  });

  it("a mismatched source file beside recompiled bytecode is still refused", () => {
    const { f } = fixture();
    installRecompiledBytecode(f, true);
    writeFileSync(join(f, "piper/lib/numpy/__init__.py"), "tampered\n");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/numpy/__init__.py does not match the hash in ` +
        `${f}/piper/lib/numpy-2.0.2.dist-info/RECORD`,
    );
  });

  it("a hashless line does not exempt a source file from its hashed line", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    writeFileSync(join(f, "piper/lib/numpy/__init__.py"), "tampered\n");
    appendFileSync(record, "numpy/__init__.py,,\n");
    const problems = piperInstallProblems(args(f)).join("\n");
    expect(problems).toContain(
      `${f}/piper/lib/numpy/__init__.py is listed in ${record} without a hash`,
    );
    expect(problems).toContain(
      `${f}/piper/lib/numpy/__init__.py does not match the hash in ${record}`,
    );
  });

  it("a hashless .pyc outside __pycache__ is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const rel = "numpy/conv_template.cpython-39.pyc";
    writeFileSync(join(f, "piper/lib", rel), "bytecode\n");
    appendFileSync(record, `${rel},,\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/${rel} is listed in ${record} without a hash`,
    );
  });

  it("an empty RECORD is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    writeFileSync(record, "");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(`${record} is empty`);
  });

  it("a RECORD line that is not path,hash,size is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    appendFileSync(record, "numpy/extra.py,sha256=Fg-ISft5iXtE3zLEg8La579iR6l-Vm_Uq8EEjqbWm8Y\n");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a line that is not path,hash,size`,
    );
  });

  it("a RECORD line whose quoting does not close is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const rel = "numpy/__init__.py";
    const digest = createHash("sha256").update("# numpy 2.0.2\n").digest("base64url");
    appendFileSync(record, `${rel},sha256=${digest},"8\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a field whose quoting does not close`,
    );
  });

  it("a RECORD line with a non-empty size that is not a decimal integer is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const rel = "numpy/__init__.py";
    const digest = createHash("sha256").update("# numpy 2.0.2\n").digest("base64url");
    appendFileSync(record, `${rel},sha256=${digest},not-a-size\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a size that is not a decimal integer`,
    );
  });

  it("a CRLF RECORD, as pip writes it, is accepted line for line", () => {
    const { f } = fixture();
    const lib = join(f, "piper/lib");
    const record = join(lib, "numpy-2.0.2.dist-info/RECORD");
    const hashed: Array<[string, string]> = [
      ["numpy/__init__.py", "# numpy 2.0.2\n"],
      ["numpy/core.py", "# core\n"],
      ["numpy/version.py", "__version__ = '2.0.2'\n"],
    ];
    const lines: string[] = [];
    for (const [rel, body] of hashed) {
      writeFileSync(join(lib, rel), body);
      const digest = createHash("sha256").update(body).digest("base64url");
      lines.push(`${rel},sha256=${digest},${Buffer.byteLength(body)}`);
    }
    const pyc = "numpy/__pycache__/core.cpython-39.pyc";
    mkdirSync(join(lib, dirname(pyc)), { recursive: true, mode: 0o755 });
    writeFileSync(join(lib, pyc), "recompiled\n");
    lines.push(`${pyc},,`, "numpy-2.0.2.dist-info/RECORD,,");
    writeFileSync(record, `${lines.join("\r\n")}\r\n`);
    expect(piperInstallProblems(args(f))).toEqual([]);
  });

  it("a carriage return inside a size is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const digest = createHash("sha256").update("# numpy 2.0.2\n").digest("base64url");
    writeFileSync(record, `numpy/__init__.py,sha256=${digest},12\r3\r\n`);
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a carriage return that is not a line ending`,
    );
  });

  it("a stray carriage return after the final CRLF is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    appendFileSync(record, "\r");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a carriage return that is not a line ending`,
    );
  });

  it("a stray carriage return on a whitespace-only line is refused", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    appendFileSync(record, "\r\t\n");
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${record} holds a carriage return that is not a line ending`,
    );
  });

  it("a plain CRLF RECORD with a trailing CRLF is accepted", () => {
    const { f } = fixture();
    const record = join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD");
    const body = "# numpy 2.0.2\n";
    const digest = createHash("sha256").update(body).digest("base64url");
    writeFileSync(
      record,
      `numpy/__init__.py,sha256=${digest},${Buffer.byteLength(body)}\r\n` +
        "numpy-2.0.2.dist-info/RECORD,,\r\n",
    );
    expect(piperInstallProblems(args(f))).toEqual([]);
  });

  it("a RECORD written with LF line endings is accepted", () => {
    const { f } = fixture();
    installDistribution(f, "numpy", "2.0.2", "\n");
    expect(piperInstallProblems(args(f))).toEqual([]);
  });

  it("a quoted path that contains a comma is accepted", () => {
    const { f } = fixture();
    const rel = "numpy/quoted,path.py";
    const body = "quoted\n";
    writeFileSync(join(f, "piper/lib", rel), body);
    const digest = createHash("sha256").update(body).digest("base64url");
    appendFileSync(
      join(f, "piper/lib/numpy-2.0.2.dist-info/RECORD"),
      `"${rel}",sha256=${digest},${Buffer.byteLength(body)}\n`,
    );
    expect(piperInstallProblems(args(f))).toEqual([]);
  });

  it("a dist-info whose METADATA names another distribution is refused", () => {
    const { f } = fixture();
    writeFileSync(
      join(f, "piper/lib/numpy-2.0.2.dist-info/METADATA"),
      "Name: six\nVersion: 2.0.2\n",
    );
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib/numpy-2.0.2.dist-info/METADATA names six, not numpy-2.0.2.dist-info`,
    );
  });

  it("an unversioned dist-info is refused", () => {
    const { f } = fixture();
    mkdirSync(join(f, "piper/lib/extra.dist-info"), { mode: 0o755 });
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib holds extra.dist-info, which is not <name>-<version>.dist-info`,
    );
  });

  it("a pinned distribution that is missing is refused", () => {
    const { f } = fixture();
    rmSync(join(f, "piper/lib/numpy-2.0.2.dist-info"), { recursive: true, force: true });
    expect(piperInstallProblems(args(f)).join("\n")).toContain(
      `${f}/piper/lib does not hold the pinned numpy 2.0.2`,
    );
  });

  it("a missing lib tree is refused", () => {
    const { f } = fixture();
    rmSync(join(f, "piper/lib"), { recursive: true, force: true });
    expect(piperInstallProblems(args(f)).join("\n")).toContain(`${f}/piper/lib cannot be listed`);
  });
});
