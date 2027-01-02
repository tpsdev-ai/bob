// bob#356: scripts/voice-host-prepare.sh on a small checkout (voice-host-checkout.ts): the folder it makes, and
// most of its refusals. This part is for macOS only: pip, the compiler, codesign and plutil are the real ones.
// Before it the values that the RUNBOOK shares with other files, and the script's pip command, on Linux too.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedInstalledFiles,
  INSTALLED_FILES,
  piperInstallProblems,
} from "../../../scripts/check-reachy-isolation.mjs";
import { pipCase, pythonWithPip } from "./runbook-pip-gate.js";
import { checkout, executable, LIB, PINNED, ROOT, run, sha256 } from "./voice-host-checkout.js";

const text = (path: string) => readFileSync(path, "utf8");
const LIMIT = 120_000;

describe("the RUNBOOK's values (bob#356)", () => {
  const runbook = text(join(ROOT, "sidecar/reachy-voice/RUNBOOK.md"));
  const value = (name: string) => runbook.split(`\n${name}=`)[1]?.split("\n")[0] ?? `no ${name}`;

  it("each link inside the RUNBOOK leads to one of its headings", () => {
    const anchors = [...runbook.matchAll(/^#+ (.*)$/gm)].map(([, heading = ""]) =>
      heading
        .toLowerCase()
        .replace(/[^\w\- ]/g, "")
        .replaceAll(" ", "-"),
    );
    const links = [...runbook.matchAll(/\]\(#([^)]*)\)/g)].map(([, link]) => link);
    expect(links).toContain("the-speech-to-text-program");
    expect(links.filter((link = "") => !anchors.includes(link))).toEqual([]);
  });

  it("names Silero's commit and sha256 and the other model's commit as the macOS job does, and that model's sha256 as launch.py does", () => {
    const workflow = text(join(ROOT, ".github/workflows/voice-launcher.yml"));
    for (const name of ["SILERO_COMMIT", "SILERO_SHA256"]) {
      expect(value(name)).toMatch(/^[0-9a-f]+$/);
      expect(workflow).toContain(`${name}: ${value(name)}\n`);
    }
    expect(workflow).toContain(`MODEL_REVISION: ${value("STT_MODEL_COMMIT")}\n`);
    const launch = text(join(ROOT, "sidecar/reachy-voice/launch.py"));
    expect(launch).toContain(`\nSTT_MODEL_SHA256 = "${value("STT_MODEL_SHA256")}"\n`);
  });

  it("the script and the macOS job give pip the same platform", () => {
    for (const file of ["scripts/voice-host-prepare.sh", ".github/workflows/voice-launcher.yml"]) {
      expect(text(join(ROOT, file)).match(/--platform \S+/g)).toEqual([
        "--platform macosx_15_0_arm64",
      ]);
    }
  });
});

describe("the script's pip command (bob#356)", () => {
  const probe = pythonWithPip();
  let at = "";
  afterAll(() => {
    if (at) rmSync(at, { recursive: true, force: true });
  });
  // With a real pip, also where there is no Mac. Compiled bytecode goes to a folder outside the target, as on a
  // Mac with a cache for it, and pip reads no index, settings or cache of this computer.
  pipCase(
    "installs the pinned wheel so that the release check passes, and compiles nothing",
    probe,
    () => {
      at = realpathSync(mkdtempSync(join(tmpdir(), "bob-voice-pip-")));
      const { from, env } = checkout(at);
      const [, command = ""] = text(join(ROOT, "scripts/voice-host-prepare.sh")).split(
        "/usr/bin/python3 -I -m pip install ",
      );
      const pip = `folder=$1 from=$2; "$3" -I -B -X "pycache_prefix=$1/pycache" -m pip install ${command.split("||")[0]}`;
      const folder = join(at, "folder");
      const { code, text: said } = run(["sh", "-c", pip, "sh", folder, from, probe.python ?? ""], {
        ...env,
        PIP_CONFIG_FILE: "/dev/null",
        PIP_NO_CACHE_DIR: "1",
        PIP_NO_INDEX: "1",
      });
      expect(code, said).toBe(0);
      cpSync(join(from, "piper-entry.py"), join(folder, "piper/piper"));
      expect(
        piperInstallProblems({
          piperDir: join(folder, "piper"),
          requirements: join(from, "piper-requirements.txt"),
          portaudioRecord: join(from, "portaudio.sha256"),
          wakewordRecord: join(from, "wakeword.sha256"),
          owners: [process.getuid?.() ?? -1],
        }),
      ).toEqual([]);
      expect(existsSync(join(folder, "pycache"))).toBe(false);
    },
    LIMIT,
  );
});

describe.skipIf(process.platform !== "darwin")("voice-host-prepare.sh (bob#356)", () => {
  let at = "";
  let made: ReturnType<typeof checkout>;
  let whole: ReturnType<typeof run>;
  beforeAll(() => {
    at = realpathSync(mkdtempSync(join(tmpdir(), "bob-voice-prepare-")));
    made = checkout(at);
    whole = made.prepare("whole");
  }, LIMIT);
  afterAll(() => rmSync(at, { recursive: true, force: true }));
  const inside = (path: string) => join(at, "whole", path);

  it("makes a folder with a release's files, and lists each but SHA256SUMS in there", () => {
    expect([whole.code, whole.text]).toEqual([0, expect.stringContaining("Ready: ")]);
    const found = run(["sh", "-c", `cd ${at}/whole && find . -type f | LC_ALL=C sort`], made.env);
    const paths = found.out.trim().split("\n");
    const sums = paths
      .filter((path) => path !== "./SHA256SUMS")
      .map((path) => `${sha256(readFileSync(inside(path)))}  ${path}\n`)
      .join("");
    expect(text(inside("SHA256SUMS"))).toBe(sums);
    expect(whole.out).toEndWith(
      `  sudo sh voice-host.sh install <the folder's whole path there> ${sha256(sums)}\n`,
    );
    const lib = paths.filter((path) => path.startsWith("./piper/lib/"));
    expect(lib).toHaveLength(9); // the wheel's seven, and pip's INSTALLER and REQUESTED
    expect(paths.filter((path) => !lib.includes(path))).toEqual([
      "./SHA256SUMS",
      "./piper/models/silero_vad.onnx",
      "./piper/piper",
      "./piper/voice.onnx",
      "./piper/voice.onnx.json",
      "./reachy-voice/dev.tps.reachy-stt.plist",
      "./reachy-voice/dev.tps.reachy-voice.plist",
      ...[...INSTALLED_FILES, "voice-launcher.record"]
        .sort()
        .map((file) => `./reachy-voice/${file}`),
      "./stt/ggml-small.en.bin",
      "./stt/reachy-stt",
      "./stt/reachy-stt.record",
      "./voice-launcher",
    ]);
  });

  it("the folder has the small checkout's files, and the wheels and their pins as the release check compares them", () => {
    // The first one compares with the real checkout, and the small one's launch.py has another sha256 for the model.
    expect(changedInstalledFiles(inside("reachy-voice"))).toEqual(["launch.py"]);
    expect(text(inside("reachy-voice/launch.py"))).toBe(text(join(made.from, "launch.py")));
    expect(
      piperInstallProblems({
        piperDir: inside("piper"),
        requirements: join(made.from, "piper-requirements.txt"),
        portaudioRecord: join(made.from, "portaudio.sha256"),
        wakewordRecord: join(made.from, "wakeword.sha256"),
        owners: [process.getuid?.() ?? -1],
      }),
    ).toEqual([]);
    expect(text(inside("piper/piper"))).toBe(text(join(made.from, "piper-entry.py")));
    expect([text(inside("piper/voice.onnx")), text(inside("piper/voice.onnx.json"))]).toEqual([
      "voice",
      "{}",
    ]);
  });

  it("records what the two builds printed, and makes the plists that launch.py derives", () => {
    const launcher = run(
      ["sh", join(made.from, "build-voice-launcher.sh"), "--verify", inside("voice-launcher")],
      made.env,
    );
    expect(launcher.code, launcher.text).toBe(0);
    for (const line of launcher.out.trim().split("\n")) expect(whole.out).toContain(`${line}\n`);
    expect(text(inside("reachy-voice/voice-launcher.record"))).toBe(
      `mode=adhoc\nsha256=${sha256(readFileSync(inside("voice-launcher")))}\n`,
    );
    expect(text(inside("stt/reachy-stt.record"))).toBe(
      `commit=${"c".repeat(40)}\nsha256=${sha256(readFileSync(inside("stt/reachy-stt")))}\n`,
    );
    const plist = (name: string) => {
      const path = inside(`reachy-voice/dev.tps.${name}.plist`);
      return JSON.parse(run(["plutil", "-convert", "json", "-o", "-", path], made.env).out);
    };
    const launch = (...words: string[]) => {
      const env = { DEVELOPER_DIR: "/Library/Developer/CommandLineTools" };
      return run(["/usr/bin/python3", "-I", inside("reachy-voice/launch.py"), ...words], env);
    };
    const derived = (...words: string[]) => JSON.parse(launch(...words).out);
    expect(plist("reachy-stt")).toEqual(derived("--stt"));
    const voice = plist("reachy-voice");
    expect(voice).toEqual(derived("--voice", inside("piper/voice.onnx")));
    const args = voice.ProgramArguments;
    expect(args[args.indexOf("--piper-model-sha256") + 1]).toBe(sha256("voice"));
    expect(args[args.indexOf("--piper-model") + 1]).toBe("/usr/local/libexec/bob/piper/voice.onnx");
    // An empty name does not mean the installed voice.
    const none = expect.stringContaining("No such file or directory: ''");
    expect(launch("--voice", "")).toMatchObject({ code: 1, out: "", err: none });
  });

  it("fetches the two models by the commits in the RUNBOOK", () => {
    expect(text(join(at, "fetched")).split("\n").slice(0, 2)).toEqual([
      `https://raw.githubusercontent.com/snakers4/silero-vad/${made.pins("SILERO_COMMIT")}/files/silero_vad.onnx`,
      `https://huggingface.co/ggerganov/whisper.cpp/resolve/${made.pins("STT_MODEL_COMMIT")}/ggml-small.en.bin`,
    ]);
    expect(text(inside("piper/models/silero_vad.onnx"))).toBe("silero");
    expect(text(inside("stt/ggml-small.en.bin"))).toBe("model");
  });

  let count = 0;
  /** Runs the script after `change`, which it takes back. It has to stop with `said`, and a folder that it
   *  began has no SHA256SUMS, so that no install can take it. */
  function refused(said: string, file: string, change: (path: string) => void, voice?: string) {
    const path = join(at, file);
    let before: Buffer | undefined;
    try {
      before = readFileSync(path);
    } catch (error) {
      expect(error).toMatchObject({ code: "ENOENT" }); // a file that only this case has
    }
    change(path);
    count += 1;
    const { code, out, err } = made.prepare(`refused-${count}`, voice);
    if (before) writeFileSync(path, before);
    else rmSync(path, { recursive: true, force: true });
    expect([file, code, err]).toEqual([file, 1, expect.stringContaining(`Stopped: ${said}`)]);
    expect(out).not.toContain("Ready");
    expect(existsSync(join(at, `refused-${count}/SHA256SUMS`))).toBe(false);
    return existsSync(join(at, `refused-${count}`));
  }
  const from = "repo/sidecar/reachy-voice";
  const write = (content: string) => (path: string) => writeFileSync(path, content);

  it("refuses before it makes the folder: another Mac, no cmake, no voice, sudo, or no answer about the Mac or the user", () => {
    const other = "this needs a Mac with Apple's chip";
    const unknown = "macOS does not say which chip and which version this Mac has";
    const nobody = "macOS does not say who runs this";
    for (const [tool, answer, status, said] of [
      ["uname", "x86_64", 0, other],
      ["uname", "arm64", 1, unknown],
      ["sw_vers", "14.7.1", 0, other],
      ["sw_vers", "15.1", 1, unknown],
      ["sw_vers", "", 0, unknown],
      ["id", "0", 0, "run this without sudo."],
      ["id", "", 1, nobody],
      ["id", "501", 1, nobody],
      ["id", "", 0, nobody],
    ] as const) {
      const stand = (path: string) =>
        executable(path, `#!/bin/sh\necho "${answer}"\nexit ${status}\n`);
      const made = refused(said, `bin/${tool}`, stand);
      expect([tool, answer, status, made]).toEqual([tool, answer, status, false]);
    }
    renameSync(join(at, "bin/cmake"), join(at, "cmake"));
    const none = made.prepare("no-cmake");
    renameSync(join(at, "cmake"), join(at, "bin/cmake"));
    expect([none.code, none.err]).toEqual([1, expect.stringContaining("cmake is missing")]);
    const gone = (path: string) => rmSync(path);
    expect(refused(`${at}/voice.onnx and`, "voice.onnx.json", gone)).toBe(false);
    expect(refused(`${at}/other.onnx and`, "other.onnx.json", write("{}"), "other.onnx")).toBe(
      false,
    );
    expect(existsSync(join(at, "no-cmake"))).toBe(false);
  });

  it("does not write into a folder that is there already", () => {
    mkdirSync(join(at, "there"));
    const { code, err } = made.prepare("there");
    expect([code, err]).toEqual([
      1,
      expect.stringContaining("the path of a folder that is not there"),
    ]);
    expect(run(["ls", "-A", join(at, "there")], made.env).text).toBe("");
  });

  const { library, model, portaudio } = PINNED;
  const other = `${sha256("installed\n")}  installed.txt\n`;
  it.each([
    ["with another hash for the model", [library, `${"0".repeat(64)}  ${LIB.model}\n`]],
    ["with another hash for the library", [`${"0".repeat(64)}  ${LIB.library}\n`, model]],
    ["without the model's line", [library]],
    ["without the library's line", [model]],
    ["with a broken line", [library, model.replace("  ", " ")]],
    ["with a hash one digit short", [library, model.slice(1)]],
    ["with the model's line without a hash", [library, `${LIB.model}\n`]],
    ["with the library's line without a hash", [`${LIB.library}\n`, model]],
    ["with the same line twice", [library, library]],
    ["with another path for the model", [library, other]],
    ["with a third line", [library, model, other]],
    ["with a zero byte before the last line end", [library, model.replaceAll("\n", "\0\n")]],
    ["with a carriage return", [library, model.replaceAll("\n", "\r\n")]],
    ["without the last line end", [library, model.trimEnd()]],
    ["that is empty", []],
  ])(
    "refuses a wakeword.sha256 %s",
    (_, lines) => {
      const said =
        "the wake word's library and model are not confirmed as the ones in wakeword.sha256.";
      expect(refused(said, `${from}/wakeword.sha256`, write(lines.join("")))).toBe(true);
    },
    LIMIT,
  );

  it.each([
    ["with another hash", `${"0".repeat(64)}  ${LIB.portaudio}\n`],
    ["with another path", other],
    ["with a second line", `${portaudio}${other}`],
    ["that is empty", ""],
  ])(
    "refuses a portaudio.sha256 %s",
    (_, record) => {
      const said = "the PortAudio library is not confirmed as the one in portaudio.sha256.";
      expect(refused(said, `${from}/portaudio.sha256`, write(record))).toBe(true);
    },
    LIMIT,
  );

  it.each(["shasum", "cmp"])(
    "refuses the wheels when %s does its work and then fails",
    (tool) => {
      const stand = (path: string) =>
        executable(path, `#!/bin/sh\n/usr/bin/${tool} "$@"\nexit 1\n`);
      expect(refused("the PortAudio library is not confirmed", `bin/${tool}`, stand)).toBe(true);
    },
    LIMIT,
  );

  it.each([
    [
      "find gives a part of the files and fails",
      "the folder's files cannot be listed",
      "find",
      'case "$*" in *SHA256SUMS*) find . -type f -name "*.py" -print0; exit 1 ;; esac',
    ],
    [
      "shasum gives each file's sum and fails",
      "the folder's files cannot be listed",
      "shasum",
      'case "$*" in *./*) shasum "$@"; exit 1 ;; esac',
    ],
    [
      "shasum gives a fetched file's sum and fails",
      "piper/models/silero_vad.onnx cannot be read",
      "shasum",
      'case "$#" in 2) shasum "$@"; exit 1 ;; esac',
    ],
    ...[
      ["gives the launcher's sum and fails", 'sed "$@"; exit 1'],
      ["gives a part of the launcher's sum", 'sed "$@" | cut -c 1-63; exit 0'],
      ["gives no sum for the launcher", "exit 0"],
      ["gives two sums for the launcher", 'sed "$@" | sed p; exit 0'],
      ["gives no hexadecimal sum for the launcher", 'sed "$@" | tr 0-9 x; exit 0'],
    ].map(([what = "", lines = ""]) => [
      `sed ${what}`,
      "the launcher's build did not give one line with its sha256",
      "sed",
      `case "$*" in *sha256=*) ${lines} ;; esac`,
    ]),
    [
      "sed gives a pin of the RUNBOOK and fails",
      "the RUNBOOK cannot be read",
      "sed",
      'case "$*" in *SILERO_COMMIT*) sed "$@"; exit 1 ;; esac',
    ],
  ])(
    "gives no SHA256SUMS when %s",
    (_, said, tool, lines) => {
      const stand = (path: string) =>
        executable(path, `#!/bin/sh\nPATH=/usr/bin:/bin\n${lines}\nexec ${tool} "$@"\n`);
      expect(refused(said, `bin/${tool}`, stand)).toBe(true);
    },
    LIMIT,
  );

  it(
    "takes a voice whose name begins with a dash",
    () => {
      for (const end of ["", ".json"]) writeFileSync(join(at, `-voice.onnx${end}`), `dash${end}`);
      const command = `cd ${at} && sh ${made.repo}/scripts/voice-host-prepare.sh -voice.onnx dash`;
      const { code, text: said } = run(["sh", "-c", command], made.env);
      expect(code, said).toBe(0);
      for (const end of ["", ".json"])
        expect(text(join(at, `dash/piper/voice.onnx${end}`))).toBe(`dash${end}`);
    },
    LIMIT,
  );

  it.each([
    [
      "a wheel that does not have its pinned sha256",
      "pip could not install the pinned wheels.",
      `${from}/piper-requirements.txt`,
      (path: string) =>
        writeFileSync(path, text(path).replace(/:[0-9a-f]{64}/, `:${"0".repeat(64)}`)),
    ],
    [
      "a wheel without a sha256 in the requirements",
      "pip could not install the pinned wheels.",
      `${from}/piper-requirements.txt`,
      (path: string) => writeFileSync(path, text(path).replace(/ \\\n.*\n/, "\n")),
    ],
    [
      "another file for Silero's model",
      "piper/models/silero_vad.onnx is not",
      "silero",
      write("x"),
    ],
    ["another file for the other model", "stt/ggml-small.en.bin is not", "model", write("x")],
    ["a fetch that fails", "this could not be fetched.", "offline", write("")],
    [
      "a RUNBOOK with two lines for a pin",
      "the RUNBOOK does not have one line SILERO_COMMIT=.",
      `${from}/RUNBOOK.md`,
      (path: string) => writeFileSync(path, `${text(path)}\nSILERO_COMMIT=${"0".repeat(40)}\n`),
    ],
    [
      "a launcher that does not build",
      "the launcher could not be built",
      `${from}/voice-launcher.c`,
      write("int main(void) { return x; }"),
    ],
    [
      "a speech-to-text program that does not build",
      "the speech-to-text program could not be built",
      `${from}/build-stt.sh`,
      write("echo sha256=; exit 1"),
    ],
    [
      "a launch.py that fails",
      "the plists could not be made",
      `${from}/launch.py`,
      write("raise SystemExit(1)"),
    ],
  ])(
    "refuses %s",
    (_, said, file, change) => {
      expect(refused(said, file, change)).toBe(true);
    },
    LIMIT,
  );

  it(
    "refuses a package that is no wheel, and does not run its setup.py",
    () => {
      const source = join(at, "other-1.0");
      mkdirSync(source);
      const setup = `open(${JSON.stringify(join(at, "ran"))}, "w")\nimport setuptools\nsetuptools.setup(name="other", version="1.0")\n`;
      writeFileSync(join(source, "setup.py"), setup);
      writeFileSync(join(source, "PKG-INFO"), "Metadata-Version: 2.1\nName: other\nVersion: 1.0\n");
      const archive = join(at, "wheels/other-1.0.tar.gz");
      expect(run(["tar", "-czf", archive, "-C", at, "other-1.0"], made.env).text).toBe("");
      const line = `other==1.0 --hash=sha256:${sha256(readFileSync(archive))}\n`;
      const add = (path: string) => writeFileSync(path, text(path) + line);
      const said = "pip could not install the pinned wheels.";
      expect(refused(said, `${from}/piper-requirements.txt`, add)).toBe(true);
      expect(existsSync(join(at, "ran"))).toBe(false);
    },
    LIMIT,
  );
});
