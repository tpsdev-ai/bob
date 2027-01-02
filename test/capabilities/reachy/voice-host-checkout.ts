// A small checkout for scripts/voice-host-prepare.sh (bob#356): the real scripts and the sidecar's real files,
// with pins of its own for what the script fetches, so that pip, the launcher's build and every comparison are
// real. Stand-ins: cmake with build-stt.sh, which makes an empty program, and curl.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dirname, "../../..");
const SIDECAR = "sidecar/reachy-voice";
export const LIB = {
  portaudio: "_sounddevice_data/portaudio-binaries/libportaudio.dylib",
  library: "pymicro_wakeword/lib/libtensorflowlite_c.dylib",
  model: "pymicro_wakeword/models/hey_jarvis.tflite",
};
export const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
export const executable = (path: string, text: string) => {
  writeFileSync(path, text);
  chmodSync(path, 0o755);
};
/** The text with `from` replaced; it has to be in there `times` times. */
export function swap(text: string, from: string, to: string, times = 1): string {
  const parts = text.split(from);
  if (parts.length !== times + 1)
    throw new Error(`${parts.length - 1} times, not ${times}: ${from}`);
  return parts.join(to);
}
export const edit = (path: string, from: string, to: string, times = 1) =>
  writeFileSync(path, swap(readFileSync(path, "utf8"), from, to, times));
export const run = (command: string[], env: Record<string, string>, timeout = 120_000) => {
  const [program = "", ...words] = command;
  const r = spawnSync(program, words, { env, encoding: "utf8", timeout });
  return { code: r.status, out: r.stdout, err: r.stderr, text: `${r.stdout}${r.stderr}` };
};

// A wheel with the files that the two records pin, its METADATA, WHEEL and a hashed RECORD. It names a package
// that is not there, so an install that looks for dependencies fails.
const WHEEL = `
import base64, hashlib, sys, zipfile
info = "fixture_pkg-1.0.dist-info"
files = {
    "fixture_pkg/__init__.py": b"VALUE = 1\\n",
    "${LIB.portaudio}": b"fixture portaudio\\n",
    "${LIB.library}": b"fixture library\\n",
    "${LIB.model}": b"fixture model\\n",
    info + "/METADATA": b"Metadata-Version: 2.1\\nName: fixture-pkg\\nVersion: 1.0\\nRequires-Dist: not-there\\n",
    info + "/WHEEL": b"Wheel-Version: 1.0\\nGenerator: bob-test\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",
}
def digest(b):
    return "sha256=" + base64.urlsafe_b64encode(hashlib.sha256(b).digest()).rstrip(b"=").decode()
record = "".join("%s,%s,%d\\n" % (p, digest(b), len(b)) for p, b in files.items()) + info + "/RECORD,,\\n"
with zipfile.ZipFile(sys.argv[1], "w") as z:
    for p, b in dict(files, **{info + "/RECORD": record}).items():
        z.writestr(p, b)
`;
export const PINNED = {
  portaudio: `${sha256("fixture portaudio\n")}  ${LIB.portaudio}\n`,
  library: `${sha256("fixture library\n")}  ${LIB.library}\n`,
  model: `${sha256("fixture model\n")}  ${LIB.model}\n`,
};
const pin = (text: string, name: string) => {
  const value = text.split(`\n${name}=`)[1]?.split("\n")[0];
  if (!value) throw new Error(`the RUNBOOK has no ${name}`);
  return value;
};

/** Makes the checkout in `at`. What the stand-in for curl writes is in `at`/silero and `at`/model. */
export function checkout(at: string) {
  const repo = join(at, "repo");
  const from = join(repo, SIDECAR);
  for (const dir of ["repo/scripts", "bin", "wheels", "tmp"])
    mkdirSync(join(at, dir), { recursive: true });
  cpSync(join(ROOT, SIDECAR), from, { recursive: true });
  cpSync(join(ROOT, "scripts/voice-host-prepare.sh"), join(repo, "scripts/voice-host-prepare.sh"));

  const wheel = join(at, "wheels/fixture_pkg-1.0-py3-none-any.whl");
  const built = run(["/usr/bin/python3", "-I", "-c", WHEEL, wheel], {});
  if (built.code !== 0) throw new Error(built.text);
  writeFileSync(
    join(from, "piper-requirements.txt"),
    `--no-index\n--find-links ${join(at, "wheels")}\nfixture-pkg==1.0 \\\n    --hash=sha256:${sha256(readFileSync(wheel))}\n`,
  );
  writeFileSync(join(from, "portaudio.sha256"), PINNED.portaudio);
  writeFileSync(join(from, "wakeword.sha256"), PINNED.library + PINNED.model);

  const runbook = readFileSync(join(from, "RUNBOOK.md"), "utf8");
  for (const [name, bytes] of [
    ["SILERO_SHA256", "silero"],
    ["STT_MODEL_SHA256", "model"],
  ] as const) {
    writeFileSync(join(at, bytes), bytes);
    edit(
      join(from, "RUNBOOK.md"),
      `\n${name}=${pin(runbook, name)}\n`,
      `\n${name}=${sha256(bytes)}\n`,
    );
  }
  edit(join(from, "launch.py"), pin(runbook, "STT_MODEL_SHA256"), sha256("model"));

  executable(join(at, "bin/cmake"), "#!/bin/sh\nexit 1\n");
  executable(
    join(from, "build-stt.sh"),
    `#!/bin/sh\nset -e\necho 'int main(void){return 0;}' | cc -x c -o "$1" -\n` +
      `echo commit=${"c".repeat(40)}\necho "sha256=$(shasum -a 256 <"$1" | cut -d ' ' -f 1)"\n`,
  );
  // Gives the file for the address, and takes note of the address.
  executable(
    join(at, "bin/curl"),
    `#!/bin/sh\nwhile [ $# -gt 1 ]; do [ "$1" != -o ] || out=$2; shift; done\necho "$1" >>${at}/fetched\n` +
      `[ ! -e ${at}/offline ] || exit 22\ncase $1 in *silero*) cp ${at}/silero "$out" ;; *) cp ${at}/model "$out" ;; esac\n`,
  );
  writeFileSync(join(at, "voice.onnx"), "voice");
  writeFileSync(join(at, "voice.onnx.json"), "{}");

  const env = {
    PATH: `${at}/bin:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: at,
    TMPDIR: join(at, "tmp"),
  };
  /** Runs the script; `folder` is a name in `at`. */
  const prepare = (folder: string, voice = "voice.onnx") =>
    run(
      ["sh", join(repo, "scripts/voice-host-prepare.sh"), join(at, voice), join(at, folder)],
      env,
    );
  return { from, pins: (name: string) => pin(runbook, name), prepare, env, repo };
}
