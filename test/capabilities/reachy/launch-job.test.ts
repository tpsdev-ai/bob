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
import { checkLaunchJob } from "../../../scripts/check-reachy-isolation.mjs";

const DARWIN = process.platform === "darwin";
// Real paths: the launcher gate compares the pinned path with its realpath.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-launch-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const tool = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice/launch.py"));
const env = { DEVELOPER_DIR: "/Library/Developer/CommandLineTools" };
const LAUNCHER_BYTES = "fixture launcher";
const LAUNCHER_SHA = createHash("sha256").update(LAUNCHER_BYTES).digest("hex");

// An ad-hoc install record for the fixture launcher.
const ADHOC_RECORD = `mode=adhoc\nsha256=${LAUNCHER_SHA}\n`;
// Points launch.py's launcher, its record and the forbidden plist paths into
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
    launch.FORBIDDEN_PLISTS = (root + "/LaunchDaemons/x.plist", root + "/LaunchAgents/x.plist")
    with open(launch.LAUNCHER, "w") as out:
        out.write(${JSON.stringify(LAUNCHER_BYTES)})
    os.chmod(launch.LAUNCHER, 0o755)
    launch.LAUNCHER_OWNER = os.getuid()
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
LAUNCHER_OWNER = os.getuid()
def run_codesign(args):
    return (0, "", "Signature=adhoc\\n") if args[:2] == ["-d", "--verbose=2"] else (1, "", "")
FORBIDDEN_PLISTS = (${JSON.stringify(join(pinned, "absent.plist"))},)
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
    launch.LAUNCHER_OWNER = os.lstat(launch.LAUNCHER).st_uid + 1
elif case == "launcher-rebuilt":
    with open(launch.LAUNCHER, "w") as out:
        out.write("a rebuilt launcher")
elif case == "record-malformed":
    with open(launch.LAUNCHER_RECORD, "w") as out:
        out.write("not a sha256\\n")
elif case in ("daemon-plist", "agent-plist"):
    target = launch.FORBIDDEN_PLISTS[0 if case == "daemon-plist" else 1]
    os.makedirs(os.path.dirname(target))
    with open(target, "wb") as out:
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
          `/voice-launcher is owned by uid ${process.getuid?.()} with mode ${mode}; install it root:wheel mode 0755 \\(RUNBOOK step 5\\)$`,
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
print(launch.LAUNCHER_OWNER, oct(launch.LAUNCHER_MODE))
`,
        tool,
      ],
      { encoding: "utf8" },
    );
    expect(shipped.status, shipped.stderr).toBe(0);
    expect(shipped.stdout).toBe("0 0o755\n");
  });

  it("the unmodified module ships the fixed label, plist, launcher, record and forbidden paths", () => {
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
print(json.dumps([launch.LABEL, launch.PLIST, launch.LAUNCHER, launch.LAUNCHER_RECORD, list(launch.FORBIDDEN_PLISTS)]))
`,
        tool,
      ],
      { encoding: "utf8" },
    );
    expect(shipped.status, shipped.stderr).toBe(0);
    expect(JSON.parse(shipped.stdout)).toEqual([
      "dev.tps.reachy-voice",
      "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist",
      "/usr/local/libexec/bob/voice-launcher",
      "/usr/local/libexec/bob/reachy-voice/voice-launcher.record",
      [
        "/Library/LaunchDaemons/dev.tps.reachy-voice.plist",
        "/Library/LaunchAgents/dev.tps.reachy-voice.plist",
      ],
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

  // The --check entry point, run as a process: check_job, check_domains and
  // the effective uid are stubbed, and codesign is an injected runner, so
  // nothing reads a real install or launchd.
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
def check_domains():
    calls.append(["check_domains"])
    return "gui/501"
def runner(args):
    calls.append(["codesign"] + args)
    if args[:2] == ["-d", "-r-"]:
        return (int(sys.argv[4]), "designated => cdhash H\\"${"0".repeat(40)}\\"\\n", "")
    return (1, "", "")
launch.check_job = check_job
launch.check_domains = check_domains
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
    let calls: string[][];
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
      });
      expect(run.calls).toEqual([
        ["check_job", "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist"],
        ["check_domains"],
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
  // is the non-root refusal test below; nothing else runs it, because past
  // that refusal it reads the host's launchd domains.
  it("runs as a script: an unsupported argument exits 1 with the usage line and prints nothing", () => {
    const result = spawnSync("python3", ["-I", tool, "--unsupported"], { encoding: "utf8" });
    expect(result.stderr).toBe("usage: launch.py [--check]\n");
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

const LABEL = "dev.tps.reachy-voice";
const PLIST = "/usr/local/libexec/bob/reachy-voice/dev.tps.reachy-voice.plist";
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
try:
    result = {"domain": launch.check_domains(runner, uid=401, lister=lambda: case["listing"], derived=case["derived"])}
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
launch.LABEL = label
try:
    launch.check_domains(uid=os.getuid(), uids=[os.getuid()])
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
