import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkLaunchJob, STT_FILES } from "../../../scripts/check-reachy-isolation.mjs";

const DARWIN = process.platform === "darwin";
// Real paths: the launcher gate compares the pinned path with its realpath.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-launch-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const tool = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice/launch.py"));
const env = { DEVELOPER_DIR: "/Library/Developer/CommandLineTools" };
const LABEL = "dev.tps.reachy-voice";
const PLIST = "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist";
const STT_PLIST = "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-stt.plist";
const MICROPHONE_RECORD = "/usr/local/libexec/bob/reachy-voice/microphone.record";
const LAUNCHER_BYTES = "fixture launcher";
const LAUNCHER_SHA = createHash("sha256").update(LAUNCHER_BYTES).digest("hex");

// An ad-hoc install record for the fixture launcher.
const ADHOC_RECORD = `mode=adhoc\nsha256=${LAUNCHER_SHA}\n`;
// Points launch.py's launcher, its record and the forbidden directories into
// `root` (argv[2]), with a launcher file there and an ad-hoc record of its
// sha256. The launcher is installed mode 0755, as RUNBOOK step 5 does; a test
// cannot chown to root, so the owner the check expects is the test account.
// The fixture launcher is not a Mach-O, so codesign is replaced by a fake
// that reads it as ad-hoc; the cases marked real below run the real codesign.
const PINS = `
def fake_adhoc_codesign(args):
    return (0, "", "Signature=adhoc\\n") if args[:2] == ["-d", "--verbose=2"] else (1, "", "")
def pin(launch, root):
    os.makedirs(root, exist_ok=True)
    launch.LAUNCHER = root + "/voice-launcher"
    launch.LAUNCHER_RECORD = root + "/voice-launcher.record"
    launch.FORBIDDEN_DIRECTORIES = (root + "/LaunchDaemons", root + "/LaunchAgents")
    with open(launch.LAUNCHER, "w") as out:
        out.write(${JSON.stringify(LAUNCHER_BYTES)})
    os.chmod(launch.LAUNCHER, 0o755)
    launch.INSTALL_OWNER = os.getuid()
    with open(launch.LAUNCHER_RECORD, "w") as out:
        out.write(${JSON.stringify(ADHOC_RECORD)})
    launch.run_codesign = fake_adhoc_codesign
`;
const fixture = `
import importlib.util,json,os,plistlib,sys
${PINS}
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
launch.INSTALL = sys.argv[2] + "/install"
launch.PIPER_DIR = sys.argv[2] + "/piper"
launch.STATE = sys.argv[2] + "/state"
pin(launch, sys.argv[2] + "/launcher")
os.makedirs(launch.PIPER_DIR, exist_ok=True)
with open(launch.PIPER_DIR + "/voice.onnx", "wb") as model:
    model.write(b"fixture model")
job = launch.launch_spec()
print(json.dumps(job), flush=True)
mutation = json.loads(sys.argv[3])
args = job["ProgramArguments"]
if mutation == "interpreter":
    args[args.index("-I") - 1] = "/usr/bin/true"
elif mutation == "isolation":
    args.remove("-I")
elif mutation == "program":
    job["Program"] = "/usr/bin/true"
elif mutation == "environment":
    job["EnvironmentVariables"] = {"PYTHONHOME": sys.argv[2]}
elif mutation == "alias":
    alias = sys.argv[2] + "/python-alias"
    if os.path.lexists(alias): os.unlink(alias)
    os.symlink(args[args.index("-I") - 1], alias)
    args[args.index("-I") - 1] = alias
elif mutation == "player":
    at = args.index("-I") - 1
    args[at:at] = ["-D", "PLAYER=/usr/bin/afplay"]
    at = args.index("--device-mute")
    args[at:at] = ["--player", "/usr/bin/afplay"]
elif mutation == "before the speech-to-text job":
    at = args.index("STT_SOCKET=" + launch.STATE + "/run/stt.sock") - 1
    del args[at:at + 6]
    del args[-6:]
    assert not [arg for arg in args if arg.startswith(("STT_", "--stt", "MICROPHONE=", "--microphone"))]
elif mutation == "before the microphone's record":
    at = args.index("MICROPHONE=" + launch.MICROPHONE_RECORD) - 1
    del args[at:at + 2]
    del args[-2:]
    assert not [arg for arg in args if arg.startswith(("MICROPHONE=", "--microphone"))]
elif isinstance(mutation, int):
    args[mutation] = "/different"
path = sys.argv[2] + "/job.plist"
with open(path, "wb") as output:
    plistlib.dump(job, output, fmt=plistlib.FMT_BINARY)
launch.check_job(path)
`;
function check(mutation: string | number | null, poison = false) {
  return spawnSync(
    "/usr/bin/python3",
    ["-I", "-c", fixture, tool, scratch, JSON.stringify(mutation)],
    {
      encoding: "utf8",
      env: poison
        ? {
            ...env,
            PYTHON_REAL: "/usr/bin/true",
            PYTHON_PREFIX: scratch,
            INSTALL: scratch,
            STATE: scratch,
            PYTHONPATH: scratch,
            PYTHONHOME: scratch,
          }
        : env,
    },
  );
}

describe("P7 fixture plist comparison through checkLaunchJob", () => {
  const launchPath = join(scratch, "fixture-launch.py");
  const plist = join(scratch, "fixture.plist");
  const pinned = join(scratch, "p7");
  const head = (python: string) => [join(pinned, "voice-launcher"), python];
  writeFileSync(
    launchPath,
    `${readFileSync(tool, "utf8")}
LAUNCHER = ${JSON.stringify(join(pinned, "voice-launcher"))}
LAUNCHER_RECORD = ${JSON.stringify(join(pinned, "voice-launcher.record"))}
INSTALL_OWNER = os.getuid()
def run_codesign(args):
    return (0, "", "Signature=adhoc\\n") if args[:2] == ["-d", "--verbose=2"] else (1, "", "")
FORBIDDEN_DIRECTORIES = (${JSON.stringify(join(pinned, "absent"))},)
def launch_spec():
    return {"ProgramArguments": ${JSON.stringify([...head("/fixture/python3"), "-I", "/fixture/sidecar.py"])}}
`,
  );
  mkdirSync(pinned, { recursive: true });
  writeFileSync(join(pinned, "voice-launcher"), LAUNCHER_BYTES);
  chmodSync(join(pinned, "voice-launcher"), 0o755);
  writeFileSync(join(pinned, "voice-launcher.record"), ADHOC_RECORD);

  it("accepts a matching plist and refuses a changed fixture interpreter", () => {
    for (const interpreter of ["/fixture/python3", "/different/python3"]) {
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          'import json,plistlib,sys; job=json.loads(sys.argv[2]); plistlib.dump(job,open(sys.argv[1],"wb"),fmt=plistlib.FMT_BINARY)',
          plist,
          JSON.stringify({ ProgramArguments: [...head(interpreter), "-I", "/fixture/sidecar.py"] }),
        ],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      const check = () => checkLaunchJob({ python: "/usr/bin/python3", launchPath, plist });
      if (interpreter === "/fixture/python3") {
        expect(check()).toEqual({ interpreter });
      } else {
        expect(check).toThrow("LAUNCH_PLIST_DIFFERS");
      }
    }
  });
});

describe.skipIf(!DARWIN)("macOS fixture plist comparison", () => {
  it("accepts the derived plist despite shell path overrides", () => {
    const result = check(null, true);
    expect(result.status, result.stderr).toBe(0);
    const job = JSON.parse(result.stdout);
    expect(job.ProgramArguments).toContain("-I");
  });

  it("derives a GUI-domain job led by the pinned launcher, with no UserName or GroupName", () => {
    const result = check(null);
    expect(result.status, result.stderr).toBe(0);
    const job = JSON.parse(result.stdout);
    expect(job.ProgramArguments[0]).toBe(join(scratch, "launcher/voice-launcher"));
    expect(job.ProgramArguments[1]).toBe("/usr/bin/sandbox-exec");
    expect(Object.keys(job).sort()).toEqual([
      "KeepAlive",
      "Label",
      "ProgramArguments",
      "RunAtLoad",
      "StandardErrorPath",
    ]);
    // Configured to start when bootstrapped and to restart if it exits; launchd
    // starting it is a host step, not proven here.
    expect(job.RunAtLoad).toBe(true);
    expect(job.KeepAlive).toBe(true);
    // bob#356 V2b: speech plays from memory; the derivation names no player.
    expect((job.ProgramArguments as string[]).filter((arg) => /player|afplay/i.test(arg))).toEqual(
      [],
    );
  });

  it("refuses the derived plist with the earlier release's --player pair and PLAYER parameter (LAUNCH_PLAYER_ARGUMENT)", () => {
    const result = check("player");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LAUNCH_PLAYER_ARGUMENT");
  });

  it("compares the fixture plist interpreter when proof.py reports the expected interpreter", () => {
    const proof = join(import.meta.dirname, "../../../sidecar/reachy-voice/proof.py");
    const report = spawnSync("/usr/bin/python3", ["-I", proof, "interp"], {
      encoding: "utf8",
      env,
    });
    expect(report.status, report.stderr).toBe(0);
    const result = check("interpreter");
    const expected = JSON.parse(result.stdout).ProgramArguments as string[];
    expect(expected[expected.indexOf("-I") - 1]).toBe(JSON.parse(report.stdout).real);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LAUNCH_PLIST_DIFFERS");
  });

  it("resolves interpreter aliases before comparison", () => {
    const result = check("alias");
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ["isolation", "LAUNCH_PLIST_DIFFERS"],
    ["program", "LAUNCH_NOT_LAUNCHER_LED"],
    ["environment", "LAUNCH_PLIST_DIFFERS"],
  ])("refuses a changed %s", (mutation, code) => {
    const result = check(mutation);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(code);
  });

  it.each([
    [
      "the speech-to-text job, whose command names no socket and no model for it",
      "before the speech-to-text job",
    ],
    ["the microphone's record, whose command names none", "before the microphone's record"],
  ])("refuses the plist from before %s", (_, mutation) => {
    const result = check(mutation);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LAUNCH_PLIST_DIFFERS");
  });

  it("refuses each changed launcher, profile parameter and sidecar path argument", () => {
    const result = check(null);
    expect(result.status, result.stderr).toBe(0);
    const args = JSON.parse(result.stdout).ProgramArguments as string[];
    const positions = args.flatMap((value, index) =>
      value.startsWith("/") || /^[A-Z_]+=/.test(value) ? [index] : [],
    );
    for (const index of positions) {
      const changed = check(index);
      expect(changed.status, `${index}: ${changed.stderr}`).toBe(1);
      expect(changed.stderr).toContain(
        index === 0 ? "LAUNCH_NOT_LAUNCHER_LED" : "LAUNCH_PLIST_DIFFERS",
      );
    }
    // One python3 run per argument (about 15): past bun's 5 s default on a
    // hosted macOS runner once.
  }, 30_000);
});

// ─── bob#356 V2b 1a: the re-pinned check's refusals ─────────────────────────
//
// Each case gives check_job a derivation (launch_spec) and a deployed plist. In
// the DRIFT cases the plist equals the derivation, so the comparison with the
// derivation passes and only the named gate can refuse: each gate holds even
// if the derivation itself regresses.

const gateFixture = `
import copy,datetime,importlib.util,json,os,plistlib,shutil,sys
${PINS}
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
real_codesign = launch.run_codesign
root, case = sys.argv[2], sys.argv[3]
pin(launch, root)
# Signing options (argv[4]): "real", a built launcher to install in place of the
# fixture one, checked with the real codesign; "record", the record to write
# (SHA256 stands for the installed launcher's sha256); "team", TEAM_ID; and
# "codesign", a fake codesign's answer {"status", "stderr"}, whose calls are
# returned; "now", the clock (an ISO time); "detail", return the refusal's text.
options = json.loads(sys.argv[4]) if len(sys.argv) > 4 else {}
calls = []
if "real" in options:
    shutil.copyfile(options["real"], launch.LAUNCHER)
    launch.run_codesign = real_codesign
if "record" in options:
    with open(launch.LAUNCHER_RECORD, "w") as out:
        out.write(options["record"].replace("SHA256", launch.file_sha256(launch.LAUNCHER)))
if "team" in options:
    launch.TEAM_ID = options["team"]
if "now" in options:
    launch.utc_now = lambda: datetime.datetime.fromisoformat(options["now"])
if "codesign" in options:
    def fake_codesign(args):
        calls.append(args)
        return (options["codesign"]["status"], "", options["codesign"].get("stderr", ""))
    launch.run_codesign = fake_codesign
chain = ["/usr/bin/sandbox-exec", "-f", "/fixture/reachy-voice.sb", "/fixture/python3", "-I", "/fixture/sidecar.py"]
derived = {"Label": launch.LABEL, "ProgramArguments": [launch.LAUNCHER] + chain, "KeepAlive": True}
deployed = copy.deepcopy(derived)
if case == "user-drift":
    derived["UserName"] = deployed["UserName"] = "jarvis-sidecar"
elif case == "group-drift":
    derived["GroupName"] = deployed["GroupName"] = "jarvis-voice"
elif case == "user-plist":
    deployed["UserName"] = "jarvis-sidecar"
elif case == "unled-drift":
    derived["ProgramArguments"] = deployed["ProgramArguments"] = list(chain)
elif case == "program-drift":
    derived["Program"] = deployed["Program"] = "/usr/bin/sandbox-exec"
elif case == "elsewhere-drift":
    derived["ProgramArguments"][0] = deployed["ProgramArguments"][0] = root + "/prep/voice-launcher"
elif case == "launcher-symlink":
    os.makedirs(root + "/prep")
    os.rename(launch.LAUNCHER, root + "/prep/voice-launcher")
    os.symlink(root + "/prep/voice-launcher", launch.LAUNCHER)
elif case == "launcher-missing":
    os.unlink(launch.LAUNCHER)
elif case == "launcher-0644":
    os.chmod(launch.LAUNCHER, 0o644)
elif case == "launcher-0775":
    os.chmod(launch.LAUNCHER, 0o775)
elif case == "launcher-owner":
    launch.INSTALL_OWNER = os.lstat(launch.LAUNCHER).st_uid + 1
elif case == "launcher-rebuilt":
    with open(launch.LAUNCHER, "w") as out:
        out.write("a rebuilt launcher")
elif case == "record-malformed":
    with open(launch.LAUNCHER_RECORD, "w") as out:
        out.write("not a sha256\\n")
elif case in ("daemon-plist", "agent-plist"):
    target = launch.FORBIDDEN_DIRECTORIES[0 if case == "daemon-plist" else 1]
    os.makedirs(target)
    with open(target + "/" + launch.LABEL + ".plist", "wb") as out:
        plistlib.dump(derived, out)
elif case == "chain":
    deployed["ProgramArguments"][3] = "/different/reachy-voice.sb"
elif case == "player-drift":
    derived["ProgramArguments"] += ["--player", "/usr/bin/afplay"]
    deployed["ProgramArguments"] += ["--player", "/usr/bin/afplay"]
elif case == "player-equals-drift":
    derived["ProgramArguments"] += ["--player=/usr/bin/afplay"]
    deployed["ProgramArguments"] += ["--player=/usr/bin/afplay"]
elif case == "player-parameter-drift":
    for job in (derived, deployed):
        job["ProgramArguments"][4:4] = ["-D", "PLAYER=/usr/bin/afplay"]
launch.launch_spec = lambda: copy.deepcopy(derived)
path = root + "/job.plist"
with open(path, "wb") as out:
    plistlib.dump(deployed, out, fmt=plistlib.FMT_BINARY)
try:
    outcome = {"interpreter": launch.check_job(path)}
except launch.LaunchCheckError as error:
    outcome = {"code": error.code}
    if error.code == "LAUNCH_LAUNCHER_MODE" or "detail" in options:
        outcome["detail"] = str(error)
if "codesign" in options:
    outcome["calls"] = calls
if "audit" in options:
    outcome["audit"] = launch.launcher_audit()
print(json.dumps(outcome))
`;
let caseCount = 0;
type Signing = {
  real?: string;
  record?: string;
  team?: string;
  codesign?: { status: number; stderr?: string };
  audit?: true;
  now?: string;
  detail?: true;
};
function gate(
  name: string,
  signing: Signing = {},
): {
  interpreter?: string;
  code?: string;
  detail?: string;
  calls?: string[][];
  audit?: Record<string, string>;
} {
  const root = join(scratch, `gate-${caseCount++}`);
  const result = spawnSync(
    "python3",
    ["-I", "-c", gateFixture, tool, root, name, JSON.stringify(signing)],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe("bob#356 V2b 1a — the re-pinned check refuses", () => {
  it("accepts a launcher-led plist equal to the derivation, with the recorded launcher", () => {
    expect(gate("valid")).toEqual({ interpreter: "/fixture/python3" });
  });

  it.each(["daemon-plist", "agent-plist"])(
    "a plist for the label in either forbidden /Library launch directory (%s)",
    (name) => {
      expect(gate(name)).toEqual({ code: "LAUNCH_DAEMON_PLIST" });
    },
  );

  it.each(["user-drift", "group-drift", "user-plist"])(
    "a plist carrying UserName or GroupName (%s)",
    (name) => {
      expect(gate(name)).toEqual({ code: "LAUNCH_USER_KEY" });
    },
  );

  it.each(["unled-drift", "program-drift", "elsewhere-drift"])(
    "a plist not led by the pinned launcher (%s)",
    (name) => {
      expect(gate(name)).toEqual({ code: "LAUNCH_NOT_LAUNCHER_LED" });
    },
  );

  it.each(["launcher-symlink", "launcher-missing"])(
    "a launcher off the pinned path (%s)",
    (name) => {
      expect(gate(name)).toEqual({ code: "LAUNCH_LAUNCHER_PATH" });
    },
  );

  it.each([
    ["launcher-0644", "0644"],
    ["launcher-0775", "0775"],
  ])("a launcher installed other than 0755 (%s)", (name, mode) => {
    expect(gate(name)).toEqual({
      code: "LAUNCH_LAUNCHER_MODE",
      detail: expect.stringMatching(
        new RegExp(
          `/voice-launcher is owned by uid ${process.getuid?.()} with mode ${mode}; install it root:wheel mode 0755 \\(RUNBOOK step 3, with a Developer ID step 5\\)$`,
        ),
      ),
    });
  });

  it("a launcher not owned by the install owner, which the shipped check pins to root", () => {
    expect(gate("launcher-owner")).toEqual({
      code: "LAUNCH_LAUNCHER_MODE",
      detail: expect.stringMatching(/ with mode 0755; install it root:wheel mode 0755 /),
    });
    const shipped = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import importlib.util,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
print(launch.INSTALL_OWNER, oct(launch.PROGRAM_MODE))
`,
        tool,
      ],
      { encoding: "utf8" },
    );
    expect(shipped.status, shipped.stderr).toBe(0);
    expect(shipped.stdout).toBe("0 0o755\n");
  });

  it("the unmodified module ships the fixed labels, plists, launcher, record and forbidden directories", () => {
    // The fixtures above replace these; this reads them from launch.py as shipped.
    const shipped = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
print(json.dumps([launch.LABEL, launch.PLIST, launch.STT_LABEL, launch.STT_PLIST, launch.LAUNCHER, launch.LAUNCHER_RECORD, list(launch.FORBIDDEN_DIRECTORIES), [launch.STT_PLIST, launch.STT_PROGRAM, launch.STT_RECORD, launch.STT_MODEL], [launch.INSTALL, launch.MICROPHONE_RECORD]]))
`,
        tool,
      ],
      { encoding: "utf8" },
    );
    expect(shipped.status, shipped.stderr).toBe(0);
    expect(JSON.parse(shipped.stdout)).toEqual([
      "dev.tps.reachy-voice",
      "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist",
      "dev.tps.reachy-stt",
      "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-stt.plist",
      "/usr/local/libexec/bob/voice-launcher",
      "/usr/local/libexec/bob/reachy-voice/voice-launcher.record",
      ["/Library/LaunchDaemons", "/Library/LaunchAgents"],
      STT_FILES,
      // The record lies in the folder that the profile lets the sidecar read.
      ["/usr/local/libexec/bob/reachy-voice", MICROPHONE_RECORD],
    ]);
  });

  it("a launcher whose sha256 differs from the recorded one", () => {
    const outcome = gate("launcher-rebuilt", { detail: true });
    expect(outcome.code).toBe("LAUNCH_LAUNCHER_HASH");
    // Under an ad-hoc record a rebuild changes the code hash the grant is pinned to.
    expect(outcome.detail).toMatch(
      /^LAUNCH_LAUNCHER_HASH: \/\S+\/voice-launcher is not the launcher whose sha256 was recorded; a rebuilt launcher needs a new record, a TCC reset and fresh consent \(RUNBOOK step 7\)$/,
    );
  });

  it("a launcher record that does not parse", () => {
    expect(gate("record-malformed")).toEqual({ code: "LAUNCH_LAUNCHER_RECORD" });
  });

  it("a chain that differs from the derivation", () => {
    expect(gate("chain")).toEqual({ code: "LAUNCH_PLIST_DIFFERS" });
  });

  it.each(["player-drift", "player-equals-drift", "player-parameter-drift"])(
    "a plist that passes --player or a PLAYER= parameter, even one equal to the derivation (%s)",
    (name) => {
      expect(gate(name)).toEqual({ code: "LAUNCH_PLAYER_ARGUMENT" });
    },
  );

  it("pins LAUNCH_PLAYER_ARGUMENT in the RUNBOOK's code table", () => {
    const runbook = readFileSync(
      join(import.meta.dirname, "../../../sidecar/reachy-voice/RUNBOOK.md"),
      "utf8",
    );
    expect(runbook).toMatch(/^\| `LAUNCH_PLAYER_ARGUMENT` \| /m);
  });
});

// ─── bob#356 V2b 1a: the launcher's signing, as its record names it ─────────

const LEAF = "0123456789abcdef0123456789abcdef01234567";
const TEAM = "ABCDE12345";
const NOTAFTER = "2031-12-04T12:00:00Z";
// The clock every non-expiry gate call with a fixed-date record runs at, so
// that only the real-clock expiry test meets the real clock.
const BEFORE_NOTAFTER = "2030-01-01T00:00:00+00:00";
const DEVELOPER_ID_RECORD = `mode=developer-id\nsha256=SHA256\nleaf=${LEAF}\nnotafter=${NOTAFTER}\n`;
const REQUIREMENT =
  'identifier "dev.tps.reachy-voice.launcher" and anchor apple generic' +
  " and certificate 1[field.1.2.840.113635.100.6.2.6]" +
  " and certificate leaf[field.1.2.840.113635.100.6.1.13]" +
  ` and certificate leaf[subject.OU] = "${TEAM}" and certificate leaf = H"${LEAF}"`;

/** launch.py's expected_requirement(leaf, team), or the code it raises; team null: the shipped TEAM_ID. */
function expectedRequirement(leaf: string, team: string | null): string {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
team = json.loads(sys.argv[3])
try:
    print(launch.expected_requirement(sys.argv[2], *([] if team is None else [team])))
except launch.LaunchCheckError as error:
    print(error.code)
`,
      tool,
      leaf,
      JSON.stringify(team),
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.replace(/\n$/, "");
}

describe("bob#356 V2b 1a — the launcher's signing record and requirement", () => {
  it("builds the expected requirement from the identifier, the Team ID and the leaf SHA-1", () => {
    expect(expectedRequirement(LEAF, TEAM)).toBe(REQUIREMENT);
  });

  it("refuses a Team ID that is not ten digits or capitals, the shipped empty one included", () => {
    for (const team of [
      null,
      "",
      "abcde12345",
      "ABCDE1234",
      "ABCDE123456",
      'ABCDE1234"',
      "ABCDE1234\n",
    ]) {
      expect(expectedRequirement(LEAF, team), JSON.stringify(team)).toBe("LAUNCH_TEAM_UNSET");
    }
    expect(expectedRequirement(LEAF.toUpperCase(), TEAM)).toBe("LAUNCH_LAUNCHER_RECORD");
  });

  it.each([
    ["the bare sha256 an earlier record held", "SHA256\n"],
    ["no sha256", "mode=adhoc\n"],
    ["an ad-hoc record with a leaf", `mode=adhoc\nsha256=SHA256\nleaf=${LEAF}\n`],
    ["a Developer ID record without notafter", `mode=developer-id\nsha256=SHA256\nleaf=${LEAF}\n`],
    ["an uppercase leaf", DEVELOPER_ID_RECORD.replace(LEAF, LEAF.toUpperCase())],
    [
      "an openssl-format notafter",
      DEVELOPER_ID_RECORD.replace(NOTAFTER, "Dec  4 12:00:00 2031 GMT"),
    ],
    ["another mode", "mode=developer-id-g1\nsha256=SHA256\n"],
    [
      "a notafter that is not a time",
      DEVELOPER_ID_RECORD.replace(NOTAFTER, "2031-02-30T12:00:00Z"),
    ],
  ])("refuses a record holding %s (LAUNCH_LAUNCHER_RECORD)", (_name, record) => {
    expect(gate("valid", { record, team: TEAM, now: BEFORE_NOTAFTER })).toEqual({
      code: "LAUNCH_LAUNCHER_RECORD",
    });
  });

  it("under a Developer ID record, asks codesign -v -R for the expected requirement and accepts its 0", () => {
    expect(
      gate("valid", {
        record: DEVELOPER_ID_RECORD,
        team: TEAM,
        codesign: { status: 0 },
        now: BEFORE_NOTAFTER,
      }),
    ).toEqual({
      interpreter: "/fixture/python3",
      calls: [["-v", "-R", `=${REQUIREMENT}`, expect.stringMatching(/\/voice-launcher$/)]],
    });
  });

  it("under a Developer ID record, refuses when codesign -v -R does not exit 0 (LAUNCH_LAUNCHER_REQUIREMENT)", () => {
    for (const status of [1, 3]) {
      expect(
        gate("valid", {
          record: DEVELOPER_ID_RECORD,
          team: TEAM,
          codesign: { status },
          now: BEFORE_NOTAFTER,
        }).code,
      ).toBe("LAUNCH_LAUNCHER_REQUIREMENT");
    }
  });

  it("under a Developer ID record, tells the operator to rebuild with the recorded identity and to reset only on a change", () => {
    expect(
      gate("valid", {
        record: DEVELOPER_ID_RECORD,
        team: TEAM,
        codesign: { status: 3 },
        detail: true,
        now: BEFORE_NOTAFTER,
      }).detail,
    ).toMatch(
      /\(codesign -v -R exited 3\); rebuild it with the recorded identity and update the record; reset and re-consent only if the Team ID, the identifier, the leaf certificate or the requirement changed \(RUNBOOK step 7\)$/,
    );
  });

  it("under a Developer ID record, refuses at and after the recorded NotAfter, before any codesign call (LAUNCH_LAUNCHER_CERT_EXPIRED)", () => {
    for (const now of ["2031-12-04T12:00:00+00:00", "2031-12-05T12:00:00+00:00"]) {
      const outcome = gate("valid", {
        record: DEVELOPER_ID_RECORD,
        team: TEAM,
        codesign: { status: 0 },
        now,
        detail: true,
      });
      expect(outcome.code, now).toBe("LAUNCH_LAUNCHER_CERT_EXPIRED");
      expect(outcome.detail).toContain(`expired at ${NOTAFTER} (the record's notafter)`);
      expect(outcome.calls).toEqual([]);
    }
    expect(
      gate("valid", {
        record: DEVELOPER_ID_RECORD,
        team: TEAM,
        codesign: { status: 0 },
        now: "2031-12-04T11:59:59+00:00",
      }).interpreter,
    ).toBe("/fixture/python3");
  });

  it("under a Developer ID record, compares the recorded NotAfter with the real clock: expired yesterday refuses, valid tomorrow passes", () => {
    const day = (offset: number) =>
      `${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 19)}Z`;
    const record = (notafter: string) => DEVELOPER_ID_RECORD.replace(NOTAFTER, notafter);
    expect(gate("valid", { record: record(day(-1)), team: TEAM, codesign: { status: 0 } })).toEqual(
      { code: "LAUNCH_LAUNCHER_CERT_EXPIRED", calls: [] },
    );
    expect(
      gate("valid", { record: record(day(1)), team: TEAM, codesign: { status: 0 } }).interpreter,
    ).toBe("/fixture/python3");
  });

  it("under a Developer ID record, refuses while launch.py pins no Team ID, before any codesign call (LAUNCH_TEAM_UNSET)", () => {
    expect(
      gate("valid", { record: DEVELOPER_ID_RECORD, codesign: { status: 0 }, now: BEFORE_NOTAFTER }),
    ).toEqual({
      code: "LAUNCH_TEAM_UNSET",
      calls: [],
    });
  });

  it("under an ad-hoc record, refuses a launcher codesign does not read as ad-hoc (LAUNCH_LAUNCHER_REQUIREMENT)", () => {
    const developerId = `Authority=Developer ID Application: Example (${TEAM})\nTeamIdentifier=${TEAM}\n`;
    expect(gate("valid", { codesign: { status: 0, stderr: developerId } })).toEqual({
      code: "LAUNCH_LAUNCHER_REQUIREMENT",
      calls: [["-d", "--verbose=2", expect.stringMatching(/\/voice-launcher$/)]],
    });
    expect(gate("valid", { codesign: { status: 1, stderr: "Signature=adhoc\n" } }).code).toBe(
      "LAUNCH_LAUNCHER_REQUIREMENT",
    );
  });

  it("refuses the audit when codesign -d -r- exits nonzero (LAUNCH_LAUNCHER_REQUIREMENT)", () => {
    const audit = (status: number) => {
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
launch.LAUNCHER_RECORD = sys.argv[3]
calls = []
def runner(args):
    calls.append(args)
    return (int(sys.argv[2]), "designated => cdhash H\\"00\\"\\n", "")
try:
    print(json.dumps({"audit": launch.launcher_audit(runner), "calls": calls}))
except launch.LaunchCheckError as error:
    print(json.dumps({"code": error.code, "calls": calls}))
`,
          tool,
          String(status),
          join(scratch, "no-such-record"),
        ],
        { encoding: "utf8" },
      );
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    const call = [["-d", "-r-", "/usr/local/libexec/bob/voice-launcher"]];
    expect(audit(1)).toEqual({ code: "LAUNCH_LAUNCHER_REQUIREMENT", calls: call });
    // Status 0 goes on to read the record, which is missing here.
    expect(audit(0)).toEqual({ code: "LAUNCH_LAUNCHER_RECORD", calls: call });
  });

  // The --check entry point, run as a process. The checks of each job, of its domains and
  // of the socket are stubbed, and so are the derivations, the accounts and the effective
  // uid. The order of the steps, the launcher's audit and the reading of its record are the
  // real ones, on the fixture's files and codesign's injected answers; nothing reads a real
  // install or launchd.
  function checkCommand(record: string, auditStatus: number) {
    const root = join(scratch, `check-command-${caseCount++}`);
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import importlib.util,json,os,sys
${PINS}
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
root = sys.argv[2]
pin(launch, root)
with open(launch.LAUNCHER_RECORD, "w") as out:
    out.write(sys.argv[3])
calls = []
def check_job(path):
    calls.append(["check_job", path])
    return "/fixture/python3"
def check_stt_job(path):
    calls.append(["check_stt_job", path])
    return {"commit": "c", "sha256": "s"}
def check_domains(label, plist, derived, uid, uids):
    calls.append(["check_domains", label, plist, derived, uid, uids])
    return "gui/501"
def runner(args):
    calls.append(["codesign"] + args)
    if args[:2] == ["-d", "-r-"]:
        return (int(sys.argv[4]), "designated => cdhash H\\"${"0".repeat(40)}\\"\\n", "")
    return (1, "", "")
launch.check_job = check_job
launch.check_stt_job = check_stt_job
launch.check_microphone = lambda: calls.append(["check_microphone"]) or "the uid"
launch.check_domains = check_domains
launch.check_stt_socket = lambda uid: calls.append(["check_stt_socket", uid])
launch.launch_spec = lambda: {"ProgramArguments": ["the sidecar's"]}
launch.stt_spec = lambda: {"ProgramArguments": ["the program's"]}
launch.sidecar_uid = lambda: 501
launch.directory_uids = lambda: [0, 501]
launch.run_codesign = runner
os.geteuid = lambda: 0
try:
    launch.main(["--check"])
finally:
    with open(root + "/calls.json", "w") as out:
        json.dump(calls, out)
`,
        tool,
        root,
        record,
        String(auditStatus),
      ],
      { encoding: "utf8" },
    );
    let calls: unknown[][];
    try {
      calls = JSON.parse(readFileSync(join(root, "calls.json"), "utf8"));
    } catch {
      throw new Error(`the --check harness wrote no call log: ${result.stderr}`);
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls, root };
  }

  it("--check prints the record and launcher.designated with the job's interpreter and domain", () => {
    const designated = `designated => cdhash H"${"0".repeat(40)}"`;
    const developerId = DEVELOPER_ID_RECORD.replace("SHA256", LAUNCHER_SHA);
    for (const [record, fields] of [
      [ADHOC_RECORD, { mode: "adhoc", sha256: LAUNCHER_SHA }],
      [developerId, { mode: "developer-id", sha256: LAUNCHER_SHA, leaf: LEAF, notafter: NOTAFTER }],
    ] as const) {
      const run = checkCommand(record, 0);
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({
        interpreter: "/fixture/python3",
        domain: "gui/501",
        launcher: { ...fields, designated },
        stt: { commit: "c", sha256: "s" },
        microphone: "the uid",
      });
      const where = [501, [0, 501]];
      expect(run.calls).toEqual([
        ["check_job", PLIST],
        ["check_stt_job", STT_PLIST],
        ["check_microphone"],
        ["check_domains", LABEL, PLIST, ["the sidecar's"], ...where],
        ["check_domains", "dev.tps.reachy-stt", STT_PLIST, ["the program's"], ...where],
        ["check_stt_socket", 501],
        ["codesign", "-d", "-r-", `${run.root}/voice-launcher`],
      ]);
    }
  });

  it("main([]) prints the derived job as JSON and nothing else", () => {
    // launch_spec is stubbed: the real derivation reads the installed tree.
    const result = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
derived = []
def launch_spec():
    derived.append(1)
    return {"Label": "dev.tps.reachy-voice", "ProgramArguments": ["/fixture/voice-launcher", "-D", "NAME=value"], "KeepAlive": True}
launch.launch_spec = launch_spec
launch.main([])
if derived != [1]:
    sys.stderr.write("launch_spec was called %d times\\n" % len(derived))
`,
        tool,
      ],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(
      '{"Label": "dev.tps.reachy-voice", "ProgramArguments": ["/fixture/voice-launcher", "-D", "NAME=value"], "KeepAlive": true}',
    );
  });

  // launch.py as a script, through its __main__ dispatch. --check as a script
  // is the non-root refusal test below; nothing else in this file runs it,
  // because past that refusal it reads the host's launchd domains.
  it("runs as a script: an unsupported argument exits 1 with the usage line and prints nothing", () => {
    const result = spawnSync("python3", ["-I", tool, "--unsupported"], { encoding: "utf8" });
    expect(result.stderr).toBe("usage: launch.py [--voice FILE | --stt | --check]\n");
    expect(result.stdout).toBe("");
    expect(result.status).toBe(1);
  });

  it("--check exits 1 with the audit's code when codesign -d -r- fails, and prints no JSON (LAUNCH_LAUNCHER_REQUIREMENT)", () => {
    const run = checkCommand(ADHOC_RECORD, 1);
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(run.stderr).toBe(
      `launch.py --check: LAUNCH_LAUNCHER_REQUIREMENT: codesign -d -r- ${run.root}/voice-launcher exited 1\n`,
    );
    expect(run.calls.at(-1)).toEqual(["codesign", "-d", "-r-", `${run.root}/voice-launcher`]);
  });

  it("checks the sha256 before the signing, and does not send a Developer ID rebuild to a TCC reset", () => {
    const outcome = gate("launcher-rebuilt", {
      record: DEVELOPER_ID_RECORD,
      team: TEAM,
      codesign: { status: 0 },
      now: BEFORE_NOTAFTER,
      detail: true,
    });
    expect(outcome.code).toBe("LAUNCH_LAUNCHER_HASH");
    expect(outcome.calls).toEqual([]);
    expect(outcome.detail).toMatch(
      /^LAUNCH_LAUNCHER_HASH: \/\S+\/voice-launcher is not the launcher whose sha256 was recorded; update the record with the new build's sha256 \(RUNBOOK step 5\), and reset and re-consent only if the Team ID, the identifier, the leaf certificate or the requirement changed \(RUNBOOK step 7\)$/,
    );
    expect(outcome.detail).not.toContain("TCC reset");
  });
});

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — the launcher's signing through the real codesign on a real ad-hoc build",
  () => {
    let built: string | undefined;
    function adhocLauncher(): string {
      if (!built) {
        const path = join(scratch, "real-launcher", "voice-launcher");
        mkdirSync(join(scratch, "real-launcher"));
        const result = spawnSync(
          join(import.meta.dirname, "../../../sidecar/reachy-voice/build-voice-launcher.sh"),
          [path],
          { encoding: "utf8" },
        );
        expect(result.status, result.stderr).toBe(0);
        built = path;
      }
      return built;
    }

    it("refuses an ad-hoc launcher under a Developer ID record (LAUNCH_LAUNCHER_REQUIREMENT)", () => {
      expect(
        gate("valid", {
          real: adhocLauncher(),
          record: DEVELOPER_ID_RECORD,
          team: TEAM,
          now: BEFORE_NOTAFTER,
        }),
      ).toEqual({ code: "LAUNCH_LAUNCHER_REQUIREMENT" });
    });

    it("accepts an ad-hoc launcher under an ad-hoc record, and its audit carries codesign's rendering of its requirement", () => {
      const cdhash = /^CDHash=([0-9a-f]{40})$/m.exec(
        spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", adhocLauncher()], {
          encoding: "utf8",
        }).stderr,
      )?.[1];
      expect(cdhash).toBeDefined();
      const outcome = gate("valid", {
        real: adhocLauncher(),
        record: "mode=adhoc\nsha256=SHA256\n",
        audit: true,
      });
      expect(outcome.interpreter).toBe("/fixture/python3");
      expect(outcome.audit?.mode).toBe("adhoc");
      expect(outcome.audit?.designated).toContain(`cdhash H"${cdhash}"`);
    });
  },
);

// ─── The domains launchd loaded the label in, through an injected runner ────

// The derived ProgramArguments the fixtures hold (shape of launch_spec()).
const CLT = "/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9";
const DERIVED = [
  "/usr/local/libexec/bob/voice-launcher",
  "/usr/bin/sandbox-exec",
  "-f",
  "/usr/local/libexec/bob/reachy-voice/reachy-voice.sb",
  "-D",
  `PYTHON_PREFIX=${CLT}`,
  "-D",
  "SOCKET=/usr/local/var/bob/reachy-voice/run/voice.sock",
  `${CLT}/bin/python3.9`,
  "-I",
  "/usr/local/libexec/bob/reachy-voice/sidecar.py",
  "--socket",
  "/usr/local/var/bob/reachy-voice/run/voice.sock",
  "--piper-model-sha256",
  "ab".repeat(32),
];
// A `launchctl print <domain>/<label>` in the format measured on macOS: the
// program line, then one tab-indented line per argument (argv[0] included),
// then other blocks such as the environment.
function printed(domain: string, path = PLIST, args = DERIVED, program = args[0]) {
  return `${domain}/${LABEL} = {
\tactive count = 0
\tpath = ${path}
\ttype = LaunchAgent
\tstate = not running

\tprogram = ${program}
\targuments = {
${args.map((arg) => `\t\t${arg}\n`).join("")}\t}

\tenvironment = {
\t\tXPC_SERVICE_NAME => ${LABEL}
\t}

\tdomain = ${domain} [100015]
}
`;
}
const NO_DOMAIN = (domain: string) => [
  112,
  "",
  `Bad request.\nCould not find domain for ${domain}\n`,
];
// A fixture `dscl . -list /Users UniqueID`: service accounts (root, daemon,
// _www, nobody as -2) and two login accounts besides the sidecar (401).
const LISTING = [
  "_www                    70",
  "bob                     502",
  "daemon                  1",
  "alice                   501",
  "jarvis-sidecar          401",
  "nobody                  -2",
  "root                    0",
  "",
].join("\n");
const OTHERS = [0, 1, 70, 501, 502, 4294967294];
const QUERY_SET = [
  "system",
  "gui/401",
  "user/401",
  ...OTHERS.flatMap((uid) => [`gui/${uid}`, `user/${uid}`]),
];
const domainFixture = `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
case = json.loads(sys.argv[2])
asked = []
def runner(args):
    asked.append(args)
    target = args[1][: -len("/" + launch.LABEL)]
    return tuple(case["answers"].get(target, [113, "", "Could not find service"]))
uids = launch.directory_uids(lambda: case["listing"])
try:
    result = {"domain": launch.check_domains(launch.LABEL, launch.PLIST, case["derived"], 401, uids, runner)}
except launch.LaunchCheckError as error:
    result = {"code": error.code}
result["asked"] = asked
print(json.dumps(result))
`;
function domains(answers: Record<string, unknown[]>, listing = LISTING, derived = DERIVED) {
  const result = spawnSync(
    "python3",
    ["-I", "-c", domainFixture, tool, JSON.stringify({ answers, listing, derived })],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as { domain?: string; code?: string; asked: string[][] };
}
const loadedIn = (...where: string[]) =>
  Object.fromEntries(where.map((domain) => [domain, [0, printed(domain), ""]]));

describe("bob#356 V2b 1a — the check reads every account's domains", () => {
  it("reads system and the gui/ and user/ domains of every listed account, service accounts included", () => {
    const result = domains(loadedIn("gui/401"));
    expect(result.domain).toBe("gui/401");
    expect(result.asked).toEqual(QUERY_SET.map((d) => ["print", `${d}/${LABEL}`]));
  });

  it("refuses the label absent from every domain (before the bootstrap)", () => {
    const result = domains({ "gui/401": NO_DOMAIN("user gui: 401") });
    expect(result.code).toBe("LAUNCH_NOT_LOADED");
    expect(result.asked).toHaveLength(QUERY_SET.length);
  });

  it.each([
    ["system"],
    ["user/401"],
    ["gui/501"],
    ["user/501"],
    ["gui/502"],
    ["user/70"],
    ["user/0"],
    ["user/4294967294"],
  ])("refuses a duplicate in %s beside gui/401", (duplicate) => {
    expect(domains(loadedIn("gui/401", duplicate)).code).toBe("LAUNCH_LOADED_TWICE");
  });

  it.each(["system", "user/401", "gui/501", "user/501", "user/70"])(
    "refuses the label loaded only in %s, not the sidecar's GUI domain",
    (domain) => {
      expect(domains(loadedIn(domain)).code).toBe("LAUNCH_NOT_SIDECAR_GUI_DOMAIN");
    },
  );

  it("refuses a domain it cannot read, instead of reading it as not loaded", () => {
    const denied = [1, "", "Could not print domain: 1: Operation not permitted\n"];
    expect(domains({ ...loadedIn("gui/401"), "user/70": denied }).code).toBe(
      "LAUNCH_DOMAIN_UNREADABLE",
    );
  });

  it("reads 125 from a gui/ domain as no GUI session there (measured as root: root's and service accounts' gui/ domains)", () => {
    const noGui = [
      125,
      "",
      "Could not print domain: 125: Domain does not support specified action\n",
    ];
    const answers = { ...loadedIn("gui/401"), "gui/0": noGui, "gui/1": noGui, "gui/70": noGui };
    expect(domains(answers).domain).toBe("gui/401");
    expect(domains({ "gui/401": noGui, "gui/0": noGui }).code).toBe("LAUNCH_NOT_LOADED");
    expect(domains({ ...loadedIn("gui/401", "user/70"), "gui/70": noGui }).code).toBe(
      "LAUNCH_LOADED_TWICE",
    );
  });

  it.each(["system", "user/401", "user/70", "user/0"])(
    "refuses 125 from %s: only a gui/ domain may answer it",
    (domain) => {
      const noGui = [
        125,
        "",
        "Could not print domain: 125: Domain does not support specified action\n",
      ];
      expect(domains({ ...loadedIn("gui/401"), [domain]: noGui }).code).toBe(
        "LAUNCH_DOMAIN_UNREADABLE",
      );
    },
  );

  it("refuses a GUI-domain job loaded from another plist", () => {
    const other = "/Users/someone/Library/LaunchAgents/dev.tps.reachy-voice.plist";
    expect(domains({ "gui/401": [0, printed("gui/401", other), ""] }).code).toBe(
      "LAUNCH_LOADED_FROM_OTHER_PLIST",
    );
  });

  it("--check refuses to run as anyone but root, before reading anything", () => {
    if (process.getuid?.() === 0) return;
    const result = spawnSync("python3", ["-I", tool, "--check"], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("LAUNCH_CHECK_NOT_ROOT");
  });
});

// ─── The job launchd holds, against the derivation ─────────────────────────

describe("bob#356 V2b 1a — the job launchd holds runs the derived command", () => {
  const live = (program: string, args: string[]) => ({
    "gui/401": [0, printed("gui/401", PLIST, args, program), ""],
  });

  it("passes a live job whose program and arguments are the derivation", () => {
    expect(domains(live(DERIVED[0], DERIVED)).domain).toBe("gui/401");
  });

  it.each([
    [
      "another program (a stale job: the plist at the pinned path replaced after the bootstrap)",
      "/usr/bin/true",
      DERIVED,
    ],
    ["another argv[0]", DERIVED[0], ["/usr/bin/true", ...DERIVED.slice(1)]],
    [
      "one argument changed",
      DERIVED[0],
      DERIVED.map((arg) => (arg === "--socket" ? "--socket-elsewhere" : arg)),
    ],
    ["the model hash changed", DERIVED[0], [...DERIVED.slice(0, -1), "cd".repeat(32)]],
    ["an argument added", DERIVED[0], [...DERIVED, "--extra"]],
    ["an argument dropped", DERIVED[0], DERIVED.slice(0, -1)],
    ["no arguments at all", DERIVED[0], []],
  ])("refuses %s with LAUNCH_LIVE_JOB_DIFFERS", (_, program, args) => {
    expect(domains(live(program, args)).code).toBe("LAUNCH_LIVE_JOB_DIFFERS");
  });

  it("refuses a live interpreter argument that is an alias (a symlink) of the derived one: no path is resolved", () => {
    // The derivation's interpreter is a real file; the live job names a real
    // symlink to it. The launcher accepts only the exact string, so the check
    // must too.
    const dir = join(scratch, "live-alias");
    mkdirSync(dir);
    const real = join(dir, "python3.9");
    const alias = join(dir, "python-alias");
    writeFileSync(real, "");
    symlinkSync(real, alias);
    expect(realpathSync(alias)).toBe(real);
    const at = DERIVED.indexOf("-I") - 1;
    const derived = DERIVED.map((arg, i) => (i === at ? real : arg));
    const aliased = derived.map((arg, i) => (i === at ? alias : arg));
    const loaded = (args: string[]) => ({
      "gui/401": [0, printed("gui/401", PLIST, args), ""],
    });
    expect(domains(loaded(derived), LISTING, derived).domain).toBe("gui/401");
    expect(domains(loaded(aliased), LISTING, derived).code).toBe("LAUNCH_LIVE_JOB_DIFFERS");
  });

  it.each([
    ["the --player pair", ["--player", "/usr/bin/afplay"]],
    ["--player=", ["--player=/usr/bin/afplay"]],
    ["the PLAYER parameter", ["-D", "PLAYER=/usr/bin/afplay"]],
    ["a joined -DPLAYER=", ["-DPLAYER=/usr/bin/afplay"]],
  ])(
    "refuses a live job that passes %s with LAUNCH_PLAYER_ARGUMENT, even when it equals the derivation",
    (_, extra) => {
      const derived = [...DERIVED, ...extra];
      expect(domains(live(derived[0] as string, derived), LISTING, derived).code).toBe(
        "LAUNCH_PLAYER_ARGUMENT",
      );
    },
  );

  it("refuses a print with no program or arguments block", () => {
    const bare = `gui/401/${LABEL} = {\n\tpath = ${PLIST}\n\tstate = not running\n}\n`;
    expect(domains({ "gui/401": [0, bare, ""] }).code).toBe("LAUNCH_LIVE_JOB_DIFFERS");
  });

  it("reads a recorded print's program and arguments, and nothing from other blocks", () => {
    // The program and arguments lines are recorded verbatim on macOS 27.2.1
    // (launchctl print gui/<uid>/com.apple.UserEventAgent-Aqua); the lines
    // around them are trimmed to the same structure.
    const recorded =
      "gui/501/com.apple.UserEventAgent-Aqua = {\n\tactive count = 1\n" +
      "\tprogram = /usr/libexec/UserEventAgent\n\targuments = {\n" +
      "\t\t/usr/libexec/UserEventAgent\n\t\t(Aqua)\n\t}\n\n" +
      "\tenvironment = {\n\t\tXPC_SERVICE_NAME => com.apple.UserEventAgent-Aqua\n\t}\n}\n";
    expect(unit({ unit: "live", output: recorded })).toEqual({
      program: "/usr/libexec/UserEventAgent",
      args: ["/usr/libexec/UserEventAgent", "(Aqua)"],
    });
  });
});

// ─── The speech-to-text job ─────────────────────────────────────────────────

/** The derived speech-to-text job, printed by launch.py as a script. */
function sttJob() {
  const result = spawnSync("python3", ["-I", tool, "--stt"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe("bob#356 V2b — launch.py --stt", () => {
  it("prints the speech-to-text job: its own profile, one process for each connection, a 0600 socket, no stderr", () => {
    const program = "/usr/local/libexec/bob/stt/reachy-stt";
    const model = "/usr/local/libexec/bob/stt/ggml-small.en.bin";
    expect(sttJob()).toEqual({
      Label: "dev.tps.reachy-stt",
      ProgramArguments: [
        "/usr/bin/sandbox-exec",
        "-f",
        "/usr/local/libexec/bob/reachy-voice/reachy-stt.sb",
        "-D",
        `STT_PROGRAM=${program}`,
        "-D",
        `STT_MODEL=${model}`,
        program,
        model,
      ],
      inetdCompatibility: { Wait: false },
      Sockets: {
        Listeners: {
          SockPathName: "/usr/local/var/bob/reachy-voice/run/stt.sock",
          SockPathMode: 0o600,
        },
      },
      StandardErrorPath: "/dev/null",
    });
  });

  it.skipIf(!DARWIN)(
    "the sidecar's command names that job's socket and model, and the microphone's record",
    () => {
      const job = JSON.parse(check(null).stdout);
      const args = job.ProgramArguments as string[];
      const socket = join(scratch, "state/run/stt.sock");
      const model = sttJob().ProgramArguments.at(-1);
      expect(args.slice(-6)).toEqual([
        "--stt-socket",
        socket,
        "--stt-model",
        model,
        "--microphone",
        MICROPHONE_RECORD,
      ]);
      for (const parameter of [
        `STT_SOCKET=${socket}`,
        `STT_MODEL=${model}`,
        `MICROPHONE=${MICROPHONE_RECORD}`,
      ]) {
        expect(args[args.indexOf(parameter) - 1], parameter).toBe("-D");
        expect(args.indexOf(parameter), parameter).toBeLessThan(args.indexOf("-I"));
      }
    },
  );
});

// --check on a whole fixture install of both jobs and a microphone's record, changed
// for each refusal. The files, their modes and the socket are real; launchctl, dscl,
// lipo and otool are answered by the fixture. launch_spec() needs the Command Line
// Tools: it is the real one on a Mac, elsewhere a fixed command. One python3 runs all
// cases.
const PAIR = `
import contextlib,importlib.util,io,json,os,plistlib,pwd,socket,stat,sys,types
${PINS}
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("microphone", os.path.dirname(sys.argv[1]) + "/microphone.py")
microphone = importlib.util.module_from_spec(spec)
spec.loader.exec_module(microphone)
shipped = dict(vars(launch))
me = os.getuid()

def write(path, text, mode):
    with open(path, "w", encoding="utf-8") as out:
        out.write(text)
    os.chmod(path, mode)

def shown(plist, args):
    return (0, "x = {\\n\\tpath = %s\\n\\tprogram = %s\\n\\targuments = {\\n%s\\t}\\n}\\n" % (plist, args[0], "".join("\\t\\t%s\\n" % a for a in args)), "")

def library(name):
    """A library's line in the listing of otool -L."""
    return "\\t" + name + " (compatibility version 1.0.0, current version 2.1.0)\\n"

def install(root):
    vars(launch).update(shipped)
    for part in ("install", "piper", "stt", "state/run"):
        os.makedirs(root + "/" + part)
    pin(launch, root)
    launch.INSTALL, launch.PIPER_DIR, launch.STATE = root + "/install", root + "/piper", root + "/state"
    write(launch.PIPER_DIR + "/voice.onnx", "a voice", 0o644)
    launch.PLIST = launch.INSTALL + "/dev.tps.reachy-voice.plist"
    launch.STT_PLIST = launch.INSTALL + "/dev.tps.reachy-stt.plist"
    launch.STT_PROGRAM, launch.STT_RECORD = root + "/stt/reachy-stt", root + "/stt/reachy-stt.record"
    launch.STT_MODEL = root + "/stt/ggml-small.en.bin"
    launch.MICROPHONE_RECORD = root + "/install/microphone.record"
    write(launch.MICROPHONE_RECORD, "Caf\u00e9 1:2\\n", 0o644)
    launch.SIDECAR_USER = pwd.getpwuid(me).pw_name
    launch.run_codesign = lambda args: (0, "designated => x\\n", "Signature=adhoc\\n")
    os.geteuid = lambda: 0
    if sys.platform != "darwin":
        launch.launch_spec = lambda: {"KeepAlive": True, "ProgramArguments": [launch.LAUNCHER, "/fixture/python3", "-I", "/fixture/sidecar.py"]}
    write(launch.STT_PROGRAM, "the program", 0o755)
    write(launch.STT_MODEL, "m" * (1 << 20) + "odel", 0o644)
    launch.STT_MODEL_SHA256 = launch.file_sha256(launch.STT_MODEL)
    write(launch.STT_RECORD, "commit=%s\\nsha256=%s\\n" % ("c" * 40, launch.file_sha256(launch.STT_PROGRAM)), 0o644)
    w = types.SimpleNamespace(voice={}, stt=launch.stt_spec(), socket=root + "/state/run/stt.sock", gui="gui/%d/" % me)
    here = os.getcwd()
    os.chdir(root + "/state/run")  # a short name: a socket's path has a limit
    w.listener = socket.socket(socket.AF_UNIX)
    w.listener.bind("stt.sock")
    os.chdir(here)
    os.chmod(w.socket, 0o600)
    w.live = {
        w.gui + launch.LABEL: shown(launch.PLIST, launch.launch_spec()["ProgramArguments"]),
        w.gui + launch.STT_LABEL: shown(launch.STT_PLIST, w.stt["ProgramArguments"]),
    }
    w.tools = {
        launch.DSCL: (0, "me %d\\nroot 0\\n" % me, ""),
        launch.LIPO: (0, "arm64\\n", ""),
        launch.OTOOL: (0, launch.STT_PROGRAM + ":\\n" + library("/System/Library/Frameworks/A.framework/A") + library("/usr/lib/libSystem.B.dylib"), ""),
    }
    launch.run_command = lambda command: (
        w.live.get(command[2], (113, "", "")) if command[0] == launch.LAUNCHCTL else w.tools[command[0]]
    )
    return w

def forbid(directory):
    os.makedirs(launch.FORBIDDEN_DIRECTORIES[directory])
    write(launch.FORBIDDEN_DIRECTORIES[directory] + "/" + launch.STT_LABEL + ".plist", "", 0o644)
def move(w, domain):
    w.live[domain + "/" + launch.STT_LABEL] = w.live.pop(w.gui + launch.STT_LABEL)
def live(w, plist, args):
    w.live[w.gui + launch.STT_LABEL] = shown(plist, args)
def otool(w, listed, status=0):
    w.tools[launch.OTOOL] = (status, "p:\\n" + listed, "")
def link(w, path):
    os.rename(path, path + ".real")
    os.symlink(path + ".real", path)
    w.stt = launch.stt_spec()  # the plist is rendered with the link in place
def not_loaded(w, change):
    w.live.clear()
    change()
def voice_not_loaded(w, change=lambda w: None):
    w.live.pop(w.gui + launch.LABEL)
    change(w)
def seen_by_lstat(path, look):
    launch.os = types.SimpleNamespace(**dict(vars(os), lstat=lambda name: look(name) if name == path else os.lstat(name)))
def another_owner(path):
    seen_by_lstat(path, lambda name: types.SimpleNamespace(st_mode=os.lstat(name).st_mode, st_uid=me + 1))
def not_readable(path):
    def look(name):
        raise PermissionError(13, "Permission denied")
    seen_by_lstat(path, look)
def folder(path, mode):
    os.unlink(path)
    os.mkdir(path)
    os.chmod(path, mode)
def plain_socket(w):
    os.unlink(w.socket)
    write(w.socket, "", 0o600)

def other_account(w):
    launch.sidecar_uid = lambda: me + 1
    w.live = {name.replace(w.gui, "gui/%d/" % (me + 1)): job for name, job in w.live.items()}

def microphone_of_another(w):
    checked = launch.check_stt_job
    def then(path):
        stt = checked(path)
        launch.INSTALL_OWNER = me + 1  # whom the next file should belong to
        return stt
    launch.check_stt_job = then

def sidecars():
    """What microphone.py makes of the record that --check saw."""
    microphone.RECORD_OWNER = launch.INSTALL_OWNER
    try:
        return microphone.read_record(launch.MICROPHONE_RECORD)
    except (microphone.Refused, OSError) as error:
        return type(error).__name__

def directory_for_a_record(w):
    os.unlink(launch.MICROPHONE_RECORD)
    os.mkdir(launch.MICROPHONE_RECORD)
    os.chmod(launch.MICROPHONE_RECORD, 0o644)

def record_to_nothing(w):
    os.unlink(launch.MICROPHONE_RECORD)
    os.symlink("nothing", launch.MICROPHONE_RECORD)

def sockets(root):
    """What the two definitions name as the speech-to-text socket, without the install's root."""
    named = [launch.stt_spec()["Sockets"]["Listeners"]["SockPathName"]]
    named += [arg for arg in launch.launch_spec()["ProgramArguments"] if "stt.sock" in arg]
    return [name.replace(root, "") for name in named]

def record(commit, more=""):
    write(launch.STT_RECORD, "commit=%s\\nsha256=%s\\n%s" % (commit, launch.file_sha256(launch.STT_PROGRAM), more), 0o644)

other = ["/usr/bin/true"]
cases = {
    "valid": lambda w: None,
    "a plain file in the place of LaunchAgents": lambda w: write(launch.FORBIDDEN_DIRECTORIES[1], "", 0o644),
    "the sidecar's plist with 1 for true": lambda w: w.voice.update(KeepAlive=1),
    "plist in LaunchDaemons that cannot be looked at": lambda w: not_readable(launch.FORBIDDEN_DIRECTORIES[0] + "/" + launch.STT_LABEL + ".plist"),
    "plist in LaunchDaemons": lambda w: forbid(0),
    "plist in LaunchAgents": lambda w: forbid(1),
    "plist absent": lambda w: w.stt.clear(),
    "plist names a user": lambda w: w.stt.update(UserName="root"),
    "plist names a group": lambda w: w.stt.update(GroupName="wheel"),
    "plist with another command": lambda w: w.stt.update(ProgramArguments=other),
    "plist without the stderr path": lambda w: w.stt.pop("StandardErrorPath"),
    "plist with a 0666 socket": lambda w: w.stt["Sockets"]["Listeners"].update(SockPathMode=0o666),
    "plist with a real for the socket's mode": lambda w: w.stt["Sockets"]["Listeners"].update(SockPathMode=384.0),
    "plist with 0 for false": lambda w: w.stt["inetdCompatibility"].update(Wait=0),
    "plist with one key more": lambda w: w.stt.update(RunAtLoad=True),
    "plist with one argument more": lambda w: w.stt["ProgramArguments"].append("more"),
    "not loaded": lambda w: w.live.pop(w.gui + launch.STT_LABEL),
    "not loaded, no socket": lambda w: not_loaded(w, lambda: os.unlink(w.socket)),
    "not loaded, socket behind a link": lambda w: not_loaded(w, lambda: link(w, w.socket)),
    "not loaded, no folder for the socket": lambda w: not_loaded(w, lambda: os.rename(launch.STATE + "/run", launch.STATE + "/away")),
    "not loaded, socket that cannot be looked at": lambda w: not_loaded(w, lambda: not_readable(w.socket)),
    "not loaded, socket's folder that cannot be looked at": lambda w: not_loaded(w, lambda: not_readable(os.path.dirname(w.socket))),
    "not loaded, launcher codesign cannot read": lambda w: not_loaded(w, lambda: vars(launch).update(run_codesign=lambda args: (int("-r-" in args), "", "Signature=adhoc\\n"))),
    "the sidecar's job not loaded": voice_not_loaded,
    "the sidecar's not loaded, this one in system": lambda w: voice_not_loaded(w, lambda w: move(w, "system")),
    "the sidecar's not loaded, a domain unreadable for this one": lambda w: voice_not_loaded(w, lambda w: w.live.update({"system/" + launch.STT_LABEL: (1, "", "")})),
    "the sidecar's not loaded, this one with another command": lambda w: voice_not_loaded(w, lambda w: live(w, launch.STT_PLIST, other)),
    "the sidecar's not loaded, this one's socket 0666": lambda w: voice_not_loaded(w, lambda w: os.chmod(w.socket, 0o666)),
    "not loaded, socket in a linked folder": lambda w: not_loaded(w, lambda: link(w, os.path.dirname(w.socket))),
    "loaded in user/": lambda w: move(w, "user/%d" % me),
    "loaded in system": lambda w: move(w, "system"),
    "loaded twice": lambda w: w.live.update({"system/" + launch.STT_LABEL: w.live[w.gui + launch.STT_LABEL]}),
    "loaded from the sidecar's plist": lambda w: live(w, launch.PLIST, w.stt["ProgramArguments"]),
    "loaded with another command": lambda w: live(w, launch.STT_PLIST, other),
    "launcher a folder": lambda w: folder(launch.LAUNCHER, 0o755),
    "program a folder": lambda w: folder(launch.STT_PROGRAM, 0o755),
    "model a folder": lambda w: folder(launch.STT_MODEL, 0o644),
    "program missing": lambda w: os.unlink(launch.STT_PROGRAM),
    "program behind a link": lambda w: link(w, launch.STT_PROGRAM),
    "program in a linked folder": lambda w: link(w, os.path.dirname(launch.STT_PROGRAM)),
    "program 0775": lambda w: os.chmod(launch.STT_PROGRAM, 0o775),
    "program 04755": lambda w: os.chmod(launch.STT_PROGRAM, 0o4755),
    "program of another owner": lambda w: another_owner(launch.STT_PROGRAM),
    "program record without a commit": lambda w: write(launch.STT_RECORD, "sha256=" + "0" * 64 + "\\n", 0o644),
    "program record with another commit line": lambda w: record("xyz"),
    "program record with a commit of one digit": lambda w: record("c"),
    "program record with a line more": lambda w: record("c" * 40, "more\\n"),
    "program record missing": lambda w: os.unlink(launch.STT_RECORD),
    "program with other bytes": lambda w: write(launch.STT_PROGRAM, "another", 0o755),
    "program for two processors": lambda w: w.tools.update({launch.LIPO: (0, "x86_64 arm64\\n", "")}),
    "program for the other processor": lambda w: w.tools.update({launch.LIPO: (0, "x86_64\\n", "")}),
    "program for arm64e": lambda w: w.tools.update({launch.LIPO: (0, "arm64e\\n", "")}),
    "program for arm64 and then x86_64": lambda w: w.tools.update({launch.LIPO: (0, "arm64 x86_64\\n", "")}),
    "program lipo cannot read": lambda w: w.tools.update({launch.LIPO: (1, "arm64\\n", "")}),
    "program with a library from elsewhere": lambda w: otool(w, library("/usr/lib/a") + library("@rpath/libwhisper.dylib")),
    "program with a library whose path leaves /usr/lib": lambda w: otool(w, library("/usr/lib/../local/lib/a.dylib")),
    "program with a library whose name begins with a blank": lambda w: otool(w, library(" /usr/lib/example.dylib")),
    "program with a library in /usr/libexec": lambda w: otool(w, library("/usr/libexec/example.dylib")),
    "program with a library in /System/LibraryExtras": lambda w: otool(w, library("/System/LibraryExtras/example.dylib")),
    "program with a library line of another form": lambda w: otool(w, library("/usr/lib/a") + "\\t/usr/lib/b\\n"),
    "program with no library listed": lambda w: otool(w, ""),
    "program otool cannot read": lambda w: otool(w, library("/usr/lib/a"), 1),
    "model missing": lambda w: os.unlink(launch.STT_MODEL),
    "model behind a link": lambda w: link(w, launch.STT_MODEL),
    "model 0666": lambda w: os.chmod(launch.STT_MODEL, 0o666),
    "model 0600": lambda w: os.chmod(launch.STT_MODEL, 0o600),
    "model of another owner": lambda w: another_owner(launch.STT_MODEL),
    "model with other bytes": lambda w: write(launch.STT_MODEL, "m" * (1 << 20) + "odes", 0o644),
    "socket missing": lambda w: os.unlink(w.socket),
    "socket path a plain file": plain_socket,
    "socket behind a link": lambda w: link(w, w.socket),
    "socket in a linked folder": lambda w: link(w, os.path.dirname(w.socket)),
    "socket below a linked folder": lambda w: link(w, launch.STATE),
    "socket 0660": lambda w: os.chmod(w.socket, 0o660),
    "socket 0400": lambda w: os.chmod(w.socket, 0o400),
    "socket of another account": other_account,
    "microphone without a record": lambda w: os.unlink(launch.MICROPHONE_RECORD),
    "microphone's record behind a link": lambda w: link(w, launch.MICROPHONE_RECORD),
    "microphone's record a link to nothing": record_to_nothing,
    "microphone's record with a second hard link": lambda w: os.link(launch.MICROPHONE_RECORD, launch.MICROPHONE_RECORD + ".other"),
    "microphone's record a directory": directory_for_a_record,
    "microphone's record under a file": lambda w: setattr(launch, "MICROPHONE_RECORD", launch.STT_PROGRAM + "/microphone.record"),
    "microphone's record of another account": microphone_of_another,
    "microphone's record 0666": lambda w: os.chmod(launch.MICROPHONE_RECORD, 0o666),
    "microphone's record 0666, not loaded": lambda w: not_loaded(w, lambda: os.chmod(launch.MICROPHONE_RECORD, 0o666)),
    "microphone's record with a second hard link, not loaded": lambda w: not_loaded(w, lambda: os.link(launch.MICROPHONE_RECORD, launch.MICROPHONE_RECORD + ".other")),
    "microphone's record empty": lambda w: write(launch.MICROPHONE_RECORD, "", 0o644),
    "microphone's record of two lines": lambda w: write(launch.MICROPHONE_RECORD, "a\\nb\\n", 0o644),
}
seen, named = {}, {}
for at, (name, change) in enumerate(cases.items()):
    root = sys.argv[2] + "/%d" % at
    w = install(root)
    change(w)
    named[name] = sockets(root)
    with open(launch.PLIST, "wb") as out:
        plistlib.dump(dict(launch.launch_spec(), **w.voice), out)
    if w.stt:
        with open(launch.STT_PLIST, "wb") as out:
            plistlib.dump(w.stt, out)
    printed = io.StringIO()
    try:
        with contextlib.redirect_stdout(printed):
            launch.main(["--check"])
        seen[name] = json.loads(printed.getvalue())
    except (SystemExit, OSError) as error:
        seen[name] = type(error).__name__ + " " + str(error) + printed.getvalue()
    if name == "valid" or name.startswith("microphone"):
        seen["sidecar: " + name] = sidecars()
    w.listener.close()
print(json.dumps({"seen": seen, "named": named}))
`;

describe("bob#356 V2b — --check covers the speech-to-text job", () => {
  let results: Record<"seen" | "named", Record<string, unknown>> | undefined;
  function all() {
    if (!results) {
      const run = spawnSync(
        DARWIN ? "/usr/bin/python3" : "python3",
        ["-I", "-c", PAIR, tool, join(scratch, "pair")],
        { encoding: "utf8", ...(DARWIN ? { env } : {}) },
      );
      expect(run.status, run.stderr).toBe(0);
      results = JSON.parse(run.stdout);
    }
    return results as NonNullable<typeof results>;
  }
  const pair = (name: string) => all().seen[name];
  // What the refusal names: the job's label, its plist, or the file itself.
  const LABELLED = /dev\.tps\.reachy-stt\b/;
  const BOTH = /: dev\.tps\.reachy-voice and dev\.tps\.reachy-stt loaded in no domain; /;
  const cases: [string, string, RegExp][] = [
    ["plist in LaunchDaemons", "LAUNCH_DAEMON_PLIST", LABELLED],
    ["plist in LaunchAgents", "LAUNCH_DAEMON_PLIST", LABELLED],
    [
      "plist in LaunchDaemons that cannot be looked at",
      "LAUNCH_DAEMON_PLIST",
      /reachy-stt\.plist cannot be inspected: Permission denied$/,
    ],
    ["the sidecar's plist with 1 for true", "LAUNCH_PLIST_DIFFERS", /reachy-voice\.plist differs /],
    ["plist names a user", "LAUNCH_USER_KEY", LABELLED],
    ["plist names a group", "LAUNCH_USER_KEY", LABELLED],
    ["plist with another command", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist without the stderr path", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist with a 0666 socket", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist with a real for the socket's mode", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist with 0 for false", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist with one key more", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["plist with one argument more", "LAUNCH_PLIST_DIFFERS", LABELLED],
    ["not loaded", "LAUNCH_NOT_LOADED", /: dev\.tps\.reachy-stt loaded in no domain; /],
    ["not loaded, no socket", "LAUNCH_NOT_LOADED", BOTH],
    ["not loaded, no folder for the socket", "LAUNCH_NOT_LOADED", BOTH],
    [
      "not loaded, socket that cannot be looked at",
      "LAUNCH_STT_SOCKET_PATH",
      /\/run\/stt\.sock cannot be inspected: /,
    ],
    [
      "not loaded, socket's folder that cannot be looked at",
      "LAUNCH_STT_SOCKET_PATH",
      /\/state\/run cannot be inspected: /,
    ],
    ["not loaded, launcher codesign cannot read", "LAUNCH_LAUNCHER_REQUIREMENT", / exited 1$/],
    [
      "the sidecar's job not loaded",
      "LAUNCH_NOT_LOADED",
      /: dev\.tps\.reachy-voice loaded in no domain; /,
    ],
    ["the sidecar's not loaded, this one in system", "LAUNCH_NOT_SIDECAR_GUI_DOMAIN", LABELLED],
    [
      "the sidecar's not loaded, a domain unreadable for this one",
      "LAUNCH_DOMAIN_UNREADABLE",
      LABELLED,
    ],
    [
      "the sidecar's not loaded, this one with another command",
      "LAUNCH_LIVE_JOB_DIFFERS",
      LABELLED,
    ],
    ["the sidecar's not loaded, this one's socket 0666", "LAUNCH_STT_SOCKET_MODE", / mode 0666; /],
    ["not loaded, socket behind a link", "LAUNCH_STT_SOCKET_PATH", /\/run\/stt\.sock is a link; /],
    ["not loaded, socket in a linked folder", "LAUNCH_STT_SOCKET_PATH", /\/state\/run is a link; /],
    ["loaded in user/", "LAUNCH_NOT_SIDECAR_GUI_DOMAIN", LABELLED],
    ["loaded in system", "LAUNCH_NOT_SIDECAR_GUI_DOMAIN", LABELLED],
    ["loaded twice", "LAUNCH_LOADED_TWICE", LABELLED],
    ["loaded from the sidecar's plist", "LAUNCH_LOADED_FROM_OTHER_PLIST", LABELLED],
    ["loaded with another command", "LAUNCH_LIVE_JOB_DIFFERS", LABELLED],
    ["launcher a folder", "LAUNCH_LAUNCHER_PATH", /\/voice-launcher is /],
    ["program a folder", "LAUNCH_STT_PROGRAM_PATH", /\/stt\/reachy-stt is /],
    ["model a folder", "LAUNCH_STT_MODEL_PATH", /\/ggml-small\.en\.bin is /],
    ["program missing", "LAUNCH_STT_PROGRAM_PATH", /\/stt\/reachy-stt is /],
    ["program behind a link", "LAUNCH_STT_PROGRAM_PATH", /\/stt\/reachy-stt is /],
    ["program in a linked folder", "LAUNCH_STT_PROGRAM_PATH", /\/stt\/reachy-stt is /],
    ["program 0775", "LAUNCH_STT_PROGRAM_MODE", / mode 0775; install it root:wheel mode 0755 /],
    ["program 04755", "LAUNCH_STT_PROGRAM_MODE", / mode 4755; install it root:wheel mode 0755 /],
    ["program of another owner", "LAUNCH_STT_PROGRAM_MODE", /\/stt\/reachy-stt is owned /],
    ["program record without a commit", "LAUNCH_STT_PROGRAM_RECORD", /\/reachy-stt\.record must /],
    [
      "program record with another commit line",
      "LAUNCH_STT_PROGRAM_RECORD",
      /\/reachy-stt\.record must /,
    ],
    [
      "program record with a commit of one digit",
      "LAUNCH_STT_PROGRAM_RECORD",
      /\/reachy-stt\.record must /,
    ],
    ["program record with a line more", "LAUNCH_STT_PROGRAM_RECORD", /\/reachy-stt\.record must /],
    ["program record missing", "LAUNCH_STT_PROGRAM_RECORD", /\/reachy-stt\.record must /],
    ["program with other bytes", "LAUNCH_STT_PROGRAM_HASH", /\/stt\/reachy-stt is not /],
    ["program for two processors", "LAUNCH_STT_PROGRAM_NOT_ARM64", /\/stt\/reachy-stt is not /],
    [
      "program for the other processor",
      "LAUNCH_STT_PROGRAM_NOT_ARM64",
      /\/stt\/reachy-stt is not /,
    ],
    ["program for arm64e", "LAUNCH_STT_PROGRAM_NOT_ARM64", /\/stt\/reachy-stt is not /],
    [
      "program for arm64 and then x86_64",
      "LAUNCH_STT_PROGRAM_NOT_ARM64",
      /\/stt\/reachy-stt is not /,
    ],
    ["program lipo cannot read", "LAUNCH_STT_PROGRAM_NOT_ARM64", /\/stt\/reachy-stt is not /],
    ["program with a library from elsewhere", "LAUNCH_STT_PROGRAM_LIBRARY", /\/stt\/reachy-stt /],
    [
      "program with a library whose path leaves /usr/lib",
      "LAUNCH_STT_PROGRAM_LIBRARY",
      /\/stt\/reachy-stt /,
    ],
    [
      "program with a library whose name begins with a blank",
      "LAUNCH_STT_PROGRAM_LIBRARY",
      /\/stt\/reachy-stt /,
    ],
    ["program with a library in /usr/libexec", "LAUNCH_STT_PROGRAM_LIBRARY", /\/stt\/reachy-stt /],
    [
      "program with a library in /System/LibraryExtras",
      "LAUNCH_STT_PROGRAM_LIBRARY",
      /\/stt\/reachy-stt /,
    ],
    [
      "program with a library line of another form",
      "LAUNCH_STT_PROGRAM_LIBRARY",
      /\/stt\/reachy-stt /,
    ],
    ["program with no library listed", "LAUNCH_STT_PROGRAM_LIBRARY", /\/stt\/reachy-stt /],
    ["program otool cannot read", "LAUNCH_STT_PROGRAM_LIBRARY", /\/stt\/reachy-stt /],
    ["model missing", "LAUNCH_STT_MODEL_PATH", /\/ggml-small\.en\.bin is /],
    ["model behind a link", "LAUNCH_STT_MODEL_PATH", /\/ggml-small\.en\.bin is /],
    ["model 0666", "LAUNCH_STT_MODEL_MODE", / mode 0666; install it root:wheel mode 0644 /],
    ["model 0600", "LAUNCH_STT_MODEL_MODE", / mode 0600; install it root:wheel mode 0644 /],
    ["model of another owner", "LAUNCH_STT_MODEL_MODE", /\/ggml-small\.en\.bin is owned /],
    ["model with other bytes", "LAUNCH_STT_MODEL_HASH", /\/ggml-small\.en\.bin is not /],
    ["socket missing", "LAUNCH_STT_SOCKET_PATH", /\/run\/stt\.sock is missing/],
    ["socket path a plain file", "LAUNCH_STT_SOCKET_PATH", /\/run\/stt\.sock is missing/],
    ["socket behind a link", "LAUNCH_STT_SOCKET_PATH", /\/run\/stt\.sock is a link; /],
    ["socket in a linked folder", "LAUNCH_STT_SOCKET_PATH", /\/state\/run is a link; /],
    ["socket below a linked folder", "LAUNCH_STT_SOCKET_PATH", /\/state is a link; /],
    ["socket 0660", "LAUNCH_STT_SOCKET_MODE", /\/run\/stt\.sock is owned .* mode 0660; /],
    ["socket 0400", "LAUNCH_STT_SOCKET_MODE", /\/run\/stt\.sock is owned .* mode 0400; /],
    ["socket of another account", "LAUNCH_STT_SOCKET_MODE", /\/run\/stt\.sock is owned /],
    [
      "microphone's record behind a link",
      "LAUNCH_MICROPHONE_PATH",
      /\/microphone\.record is missing/,
    ],
    [
      "microphone's record a link to nothing",
      "LAUNCH_MICROPHONE_PATH",
      /\/microphone\.record is missing/,
    ],
    [
      "microphone's record with a second hard link",
      "LAUNCH_MICROPHONE_PATH",
      /\/microphone\.record has a second hard link/,
    ],
    [
      "microphone's record a directory",
      "LAUNCH_MICROPHONE_PATH",
      /\/microphone\.record is missing, of another kind/,
    ],
    [
      "microphone's record under a file",
      "LAUNCH_MICROPHONE_PATH",
      /\/microphone\.record is missing/,
    ],
    [
      "microphone's record of another account",
      "LAUNCH_MICROPHONE_MODE",
      /\/microphone\.record is owned by .* mode 0644; write it root:wheel/,
    ],
    [
      "microphone's record 0666",
      "LAUNCH_MICROPHONE_MODE",
      / mode 0666; write it root:wheel mode 0644 /,
    ],
    ["microphone's record 0666, not loaded", "LAUNCH_MICROPHONE_MODE", / mode 0666; /],
    [
      "microphone's record with a second hard link, not loaded",
      "LAUNCH_MICROPHONE_PATH",
      / has a second hard link/,
    ],
    ["microphone's record empty", "LAUNCH_MICROPHONE_RECORD", /\/microphone\.record must /],
    ["microphone's record of two lines", "LAUNCH_MICROPHONE_RECORD", /\/microphone\.record must /],
  ];

  it.each([
    ["nothing at the forbidden places", "valid", "Caf\u00e9 1:2"],
    [
      "a plain file where the folder LaunchAgents would be",
      "a plain file in the place of LaunchAgents",
      "Caf\u00e9 1:2",
    ],
    ["no record of a microphone", "microphone without a record", null],
  ])(
    "accepts the two installed and loaded jobs, and prints the program's record and the microphone's UID, or null without its record (%s)",
    (_, name, microphone) => {
      expect(pair(name)).toMatchObject({
        interpreter: DARWIN
          ? expect.stringMatching(/^\/Library\/Developer\/CommandLineTools\/.*\/python3/)
          : "/fixture/python3",
        domain: `gui/${process.getuid?.()}`,
        launcher: { mode: "adhoc", sha256: LAUNCHER_SHA },
        stt: {
          commit: "c".repeat(40),
          sha256: createHash("sha256").update("the program").digest("hex"),
        },
        microphone,
      });
    },
  );

  it.each(cases)("refuses a job with its %s with %s, and prints no JSON", (name, code, detail) => {
    const refused = pair(name) as string;
    expect(refused).toStartWith(`SystemExit launch.py --check: ${code}: `);
    expect(refused).toMatch(detail);
    expect(refused).not.toContain("{");
  });

  // On a Mac the sidecar's command too: launch_spec() is the real one there.
  it.each(["valid", "not loaded, no socket", "socket behind a link", "socket in a linked folder"])(
    "names the fixed path of the socket in what it derives (%s)",
    (name) => {
      const path = "/state/run/stt.sock";
      expect(all().named[name]).toEqual(DARWIN ? [path, `STT_SOCKET=${path}`, path] : [path]);
    },
  );

  it("fails without the job's plist: the sidecar's job alone is not enough", () => {
    expect(pair("plist absent")).toMatch(/^FileNotFoundError .*dev\.tps\.reachy-stt\.plist'$/);
  });

  it("microphone.py refuses each microphone's record of these that --check refuses, and both read one UID from a right one", () => {
    expect(pair("sidecar: valid")).toBe("Caf\u00e9 1:2");
    expect(pair("sidecar: microphone without a record")).toBe("FileNotFoundError");
    const records = cases.map(([name]) => name).filter((name) => name.startsWith("microphone"));
    for (const name of records)
      expect(pair(`sidecar: ${name}`), name).toMatch(/^(\w+Error|Refused)$/);
    const pattern = (file: string, name: string) => {
      const source = readFileSync(join(tool, "..", file), "utf8");
      return new RegExp(`^${name} = re\\.compile\\(r"(.+)"\\)`, "m").exec(source)?.[1];
    };
    const form = pattern("microphone.py", "RECORD");
    expect(form).toBeTruthy();
    expect(pattern("launch.py", "MICROPHONE_UID")).toBe(form ?? "");
  });

  it("has a row for each of its codes in the RUNBOOK's table", () => {
    const runbook = readFileSync(
      join(import.meta.dirname, "../../../sidecar/reachy-voice/RUNBOOK.md"),
      "utf8",
    );
    const rows = runbook.split("\n").filter((line) => line.startsWith("| `LAUNCH_"));
    for (const code of new Set(cases.map(([, code]) => code))) {
      expect(
        rows.filter((row) => row.split(" | ")[0].includes(`\`${code}\``)),
        code,
      ).toHaveLength(1);
    }
  });
});

// ─── The directory listing and the sidecar account, as units ───────────────

const unitFixture = `
import importlib.util,json,os,pwd,sys,types
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
case = json.loads(sys.argv[2])
try:
    if case["unit"] == "sidecar-real":
        # The production default lookup (pwd.getpwnam), no stub.
        launch.SIDECAR_USER = pwd.getpwuid(os.getuid()).pw_name if case["user"] is None else case["user"]
        result = {"uid": launch.sidecar_uid(), "self": os.getuid()}
    elif case["unit"] == "directory":
        result = {"uids": launch.directory_uids(lambda: case["listing"])}
    elif case["unit"] == "dscl":
        launch.DSCL = case["dscl"]
        result = {"uids": launch.directory_uids()}
    elif case["unit"] == "live":
        program, args = launch.live_job(case["output"])
        result = {"program": program, "args": args}
    else:
        accounts = case["accounts"]
        def lookup(name):
            if name not in accounts:
                raise KeyError(name)
            return types.SimpleNamespace(pw_uid=accounts[name])
        result = {"uid": launch.sidecar_uid(lookup)}
except launch.LaunchCheckError as error:
    result = {"code": error.code}
print(json.dumps(result))
`;
function unit(input: Record<string, unknown>) {
  const result = spawnSync("python3", ["-I", "-c", unitFixture, tool, JSON.stringify(input)], {
    encoding: "utf8",
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe("bob#356 V2b 1a — directory_uids and sidecar_uid", () => {
  it("lists every account's uid, service accounts included, nobody as its unsigned uid", () => {
    expect(unit({ unit: "directory", listing: LISTING })).toEqual({
      uids: [0, 1, 70, 401, 501, 502, 4294967294],
    });
  });

  it.each([
    ["a line without a uid", "root 0\njust-a-name\n"],
    ["a uid that is not a number", "root 0\nalice five\n"],
    ["an empty listing", "\n"],
  ])("refuses %s", (_, listing) => {
    expect(unit({ unit: "directory", listing })).toEqual({ code: "LAUNCH_DIRECTORY_UNREADABLE" });
  });

  it("refuses a dscl that exits nonzero, whatever it printed", () => {
    const stub = join(scratch, "dscl-fails");
    writeFileSync(stub, "#!/bin/sh\necho 'root 0'\nexit 1\n");
    chmodSync(stub, 0o755);
    expect(unit({ unit: "dscl", dscl: stub })).toEqual({ code: "LAUNCH_DIRECTORY_UNREADABLE" });
  });

  it("finds the sidecar account's uid, and refuses a host without it", () => {
    expect(unit({ unit: "sidecar", accounts: { "jarvis-sidecar": 401 } })).toEqual({ uid: 401 });
    expect(unit({ unit: "sidecar", accounts: { alice: 501 } })).toEqual({
      code: "LAUNCH_NO_SIDECAR_USER",
    });
  });

  // The same function with its real default lookup (pwd.getpwnam), on every
  // platform. Read-only: the sidecar account itself is never looked up here.
  it("with the real lookup, finds this account's own uid by its name", () => {
    const result = unit({ unit: "sidecar-real", user: null });
    expect(result.uid).toBe(result.self);
    expect(result.uid).toBe(process.getuid?.());
  });

  it("with the real lookup, finds nobody's uid as `id -u nobody` prints it", () => {
    const id = spawnSync("id", ["-u", "nobody"], { encoding: "utf8" });
    expect(id.status, id.stderr).toBe(0);
    const expected = Number(id.stdout.trim());
    expect(Number.isInteger(expected)).toBe(true);
    expect(unit({ unit: "sidecar-real", user: "nobody" }).uid).toBe(expected);
  });

  it("with the real lookup, refuses a name no account can have (':' and '/')", () => {
    expect(unit({ unit: "sidecar-real", user: "no:such/account" })).toEqual({
      code: "LAUNCH_NO_SIDECAR_USER",
    });
  });
});

// ─── The default runner and lister on this host (read-only) ─────────────────

const hostFixture = `
import importlib.util,json,os,re,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
label = sys.argv[2]
result = {"uids": launch.directory_uids()}
status, out, _ = launch.run_launchctl(["print", "system/" + label])
source = re.search(r"^\\tpath = (.*)$", out, re.MULTILINE)
result["status"], result["path"] = status, source.group(1) if source else None
try:
    launch.check_domains(label, launch.PLIST, [], os.getuid(), [os.getuid()])
    result["code"] = None
except launch.LaunchCheckError as error:
    result["code"] = error.code
print(json.dumps(result))
`;
function host(label: string) {
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", hostFixture, tool, label], {
    encoding: "utf8",
    env,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    uids: number[];
    status: number;
    path: string | null;
    code: string | null;
  };
}

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the default runner and lister on this host", () => {
  it("lists this host's accounts with dscl, root and this account included", () => {
    const { uids } = host(`dev.tps.reachy-voice.absent-${process.pid}`);
    expect(uids).toContain(0);
    expect(uids).toContain(process.getuid?.() ?? -1);
  });

  it("reads an absent label as loaded nowhere (exit statuses 112/113), not as unreadable", () => {
    const result = host(`dev.tps.reachy-voice.absent-${process.pid}`);
    expect(result.status).toBe(113);
    expect(result.code).toBe("LAUNCH_NOT_LOADED");
  });

  it("reads a real system daemon's launchctl print: exit 0, a plist path, refused as not the sidecar's GUI domain", () => {
    const result = host("com.apple.logd");
    expect(result.status).toBe(0);
    expect(result.path).toMatch(/^\/.+\.plist$/);
    expect(result.code).toBe("LAUNCH_NOT_SIDECAR_GUI_DOMAIN");
  });
});
