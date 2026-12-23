// bob#356 V2b slice 1a: host proofs for the voice-launcher, run by the macOS
// CI job (.github/workflows/voice-launcher.yml, "macos-launcher"), opt-in elsewhere.
//
//   BOB_ROOT_PROOFS=1     runs the built launcher under real root (`sudo -n`)
//                         and asserts the refusal; reads every account's
//                         launchd domains as root.
//   BOB_LAUNCHD_PROOFS=1  bootstraps temporary jobs, led by the built
//                         launcher at a temporary path (or, for the stale-job
//                         case, by another program), into this account's GUI
//                         domain (and once into its user domain), and runs
//                         launch.py's check_domains, live-job comparison
//                         included, against real launchctl output. Without a
//                         GUI session for this account it FAILS with
//                         NO_GUI_SESSION: a skipped proof is not a pass. No job
//                         ever runs (no RunAtLoad, no KeepAlive) and each is
//                         booted out afterwards.
//   BOB_GRANT_PROBE_PROOFS=1  runs the built launcher with --grant-probe as
//                         this account (not the sidecar account, no terminal)
//                         and asserts the refusal.
//
// None ever runs the microphone. Each is skipped, by name, when its variable
// is unset; the CI job sets all three. They bootstrap, run sudo or run the
// release binary's probe, so they belong to the CI runner, not to a
// developer's or a production host.

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

const DARWIN = process.platform === "darwin";
const ROOT_PROOFS = DARWIN && process.env.BOB_ROOT_PROOFS === "1";
const LAUNCHD_PROOFS = DARWIN && process.env.BOB_LAUNCHD_PROOFS === "1";
const GRANT_PROBE_PROOFS = DARWIN && process.env.BOB_GRANT_PROBE_PROOFS === "1";
const DIR = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice"));
const BUILD = join(DIR, "build-voice-launcher.sh");
const LAUNCH = join(DIR, "launch.py");
const ENV = { DEVELOPER_DIR: "/Library/Developer/CommandLineTools" };
// bun's default is 5 s; as root the survey and the check read system plus the
// gui/ and user/ domains of every account in the directory (a hosted runner
// lists about a hundred service accounts), one launchctl print each.
const HOST_PROOF_TIMEOUT = 180_000;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-launcher-host-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let launcher: string | undefined;
function built(): string {
  if (!launcher) {
    const path = join(scratch, "voice-launcher");
    const result = spawnSync(BUILD, [path], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    launcher = path;
  }
  return launcher;
}

function derivedChain(): string[] {
  const code = `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
launch.file_sha256 = lambda path: "0123456789abcdef" * 4
print(json.dumps(launch.launch_spec()["ProgramArguments"][1:]))
`;
  const result = spawnSync("/usr/bin/python3", ["-I", "-c", code, LAUNCH], {
    encoding: "utf8",
    env: ENV,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe.skipIf(!ROOT_PROOFS)(
  "bob#356 V2b 1a — the launcher under real root (BOB_ROOT_PROOFS)",
  () => {
    it(
      "refuses to run as root, with the fixed code and exit 64, for the fixed command and for any other",
      () => {
        const path = built();
        for (const argv of [derivedChain(), ["--help"], ["--grant-probe"]]) {
          const result = spawnSync("/usr/bin/sudo", ["-n", path, ...argv], { encoding: "utf8" });
          expect(result.status, result.stderr).toBe(64);
          expect(result.stderr).toBe("voice-launcher: VOICE_LAUNCHER_ROOT_REFUSED\n");
          expect(result.stdout).toBe("");
        }
      },
      HOST_PROOF_TIMEOUT,
    );
  },
);

describe.skipIf(!GRANT_PROBE_PROOFS)(
  "bob#356 V2b 1a — the built launcher's grant probe as this account (BOB_GRANT_PROBE_PROOFS)",
  () => {
    it(
      "refuses --grant-probe for an account that is not the sidecar account, with no terminal (65)",
      () => {
        expect(userInfo().username).not.toBe("jarvis-sidecar");
        const result = spawnSync(built(), ["--grant-probe"], {
          encoding: "utf8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 15_000,
        });
        expect(result.status, result.stderr).toBe(65);
        expect(result.stderr).toBe("voice-launcher: VOICE_LAUNCHER_PROBE_NOT_SIDECAR\n");
        expect(result.stdout).toBe("");
      },
      HOST_PROOF_TIMEOUT,
    );
  },
);

// check_domains against real launchctl output: LABEL and PLIST point at the
// temporary job. argv: launch.py, case JSON {label, plist, uid, derived, all, skipLive}.
const CHECK = `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
case = json.loads(sys.argv[2])
launch.LABEL, launch.PLIST = case["label"], case["plist"]
if case["skipLive"]:
    # The same check with the live-job comparison removed, to show what it adds.
    launch.check_live_job = lambda *args: None
statuses = {}
def runner(args):
    answer = launch.run_launchctl(args)
    statuses[args[1].rsplit("/", 1)[0]] = answer[0]
    return answer
# As root, first read every domain of the full query set, so a status the
# check does not expect is reported for every domain, not only the first.
if case["all"]:
    for domain in launch.query_domains(case["uid"], launch.directory_uids()):
        runner(["print", domain + "/" + launch.LABEL])
survey = dict(statuses)
statuses.clear()
try:
    if case["all"]:
        result = {"domain": launch.check_domains(runner, uid=case["uid"], derived=case["derived"])}
    else:
        result = {"domain": launch.check_domains(runner, uid=case["uid"], uids=[case["uid"]], derived=case["derived"])}
except launch.LaunchCheckError as error:
    result = {"code": error.code, "detail": str(error)}
read = survey or statuses
result["read"] = len(statuses)
result["noGui"] = sorted(d for d, s in read.items() if d.startswith("gui/") and s == launch.NO_GUI_SESSION)
result["unusual"] = {d: s for d, s in read.items() if s not in launch.NOT_LOADED and d not in result["noGui"]}
print(json.dumps(result))
`;
type Checked = {
  domain?: string;
  code?: string;
  detail?: string;
  read: number;
  noGui: string[];
  unusual: Record<string, number>;
};
const sudo = (args: string[]) => spawnSync("/usr/bin/sudo", ["-n", ...args], { encoding: "utf8" });
// derived: the ProgramArguments the job must run (the temporary job's own).
function check(
  label: string,
  plist: string,
  uid: number,
  derived: string[],
  { asRoot = false, skipLive = false } = {},
): Checked {
  const input = JSON.stringify({ label, plist, uid, derived, all: asRoot, skipLive });
  const python = ["/usr/bin/python3", "-I", "-c", CHECK, LAUNCH, input];
  const result = asRoot
    ? spawnSync(
        "/usr/bin/sudo",
        ["-n", "/usr/bin/env", `DEVELOPER_DIR=${ENV.DEVELOPER_DIR}`, ...python],
        {
          encoding: "utf8",
        },
      )
    : spawnSync(python[0], python.slice(1), { encoding: "utf8", env: ENV });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

function launchctl(args: string[]) {
  return spawnSync("/bin/launchctl", args, { encoding: "utf8" });
}

function writePlist(path: string, job: Record<string, unknown>) {
  const written = spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-c",
      "import json,plistlib,sys; plistlib.dump(json.loads(sys.argv[2]), open(sys.argv[1], 'wb'))",
      path,
      JSON.stringify(job),
    ],
    { encoding: "utf8" },
  );
  expect(written.status, written.stderr).toBe(0);
}

// This account's uid, or a NO_GUI_SESSION failure: a skipped proof is not a pass.
function guiSession(): number {
  const uid = process.getuid?.() as number;
  const session = launchctl(["print", `gui/${uid}`]);
  if (session.status !== 0) {
    throw new Error(
      `NO_GUI_SESSION: launchctl print gui/${uid} exited ${session.status}: this account has no GUI session, so the GUI-domain bootstrap proof cannot run (it is not skipped)`,
    );
  }
  return uid;
}

// A bootstrap right after a bootout of the same label can race launchd's
// teardown; retry briefly, then report the last answer.
function bootstrap(domain: string, plist: string) {
  let result = launchctl(["bootstrap", domain, plist]);
  for (let attempt = 0; attempt < 10 && result.status !== 0; attempt++) {
    Bun.sleepSync(200);
    result = launchctl(["bootstrap", domain, plist]);
  }
  return result;
}

describe.skipIf(!LAUNCHD_PROOFS)(
  "bob#356 V2b 1a — a real job led by the built launcher (BOB_LAUNCHD_PROOFS)",
  () => {
    it(
      "is reported in gui/<uid>, refused from another plist, refused alone in user/<uid>, and refused beside a system copy",
      () => {
        const uid = guiSession();
        const label = `dev.tps.reachy-voice.proof-${process.pid}`;
        // Never started: no RunAtLoad, no KeepAlive, no other trigger.
        const job = {
          Label: label,
          ProgramArguments: [built(), ...derivedChain()],
          RunAtLoad: false,
          KeepAlive: false,
        };
        const plist = join(scratch, `${label}.plist`);
        writePlist(plist, job);
        // launchd loads a user/<uid> job only with this session type.
        const background = join(scratch, `${label}.background.plist`);
        writePlist(background, { ...job, LimitLoadToSessionType: "Background" });
        // A root-owned copy, for the system domain and the refused gui/ bootstraps.
        const systemCopy = join(scratch, `${label}.system.plist`);
        const refusedGui: string[] = [];
        try {
          const bootstrapped = launchctl(["bootstrap", `gui/${uid}`, plist]);
          expect(bootstrapped.status, bootstrapped.stderr).toBe(0);
          const printed = launchctl(["print", `gui/${uid}/${label}`]);
          expect(printed.status, printed.stderr).toBe(0);
          expect(printed.stdout).toContain(`\tpath = ${plist}\n`);
          expect(printed.stdout).toContain(`\tprogram = ${built()}\n`);

          const reported = check(label, plist, uid, job.ProgramArguments);
          expect(reported.domain, reported.detail).toBe(`gui/${uid}`);
          expect(reported.unusual).toEqual({ [`gui/${uid}`]: 0 });
          expect(check(label, join(scratch, "another.plist"), uid, job.ProgramArguments).code).toBe(
            "LAUNCH_LOADED_FROM_OTHER_PLIST",
          );
          if (ROOT_PROOFS) {
            // As root: every account in the directory, service accounts
            // included. Every status is 112 or 113 except the job's own 0 and
            // 125 from gui/ domains of accounts without a GUI session.
            const all = check(label, plist, uid, job.ProgramArguments, { asRoot: true });
            console.log(
              `as root: ${all.read} domains read; gui/ domains answering 125: ${all.noGui.join(" ")}`,
            );
            expect(all.unusual, all.detail).toEqual({ [`gui/${uid}`]: 0 });
            expect(all.domain, all.detail).toBe(`gui/${uid}`);
            expect(all.read).toBeGreaterThan(3);
            // Such a gui/ domain holds no job: launchd refuses a bootstrap
            // into it with the same 125 (root's, and one service account's).
            const installed = sudo([
              "/usr/bin/install",
              "-o",
              "root",
              "-g",
              "wheel",
              "-m",
              "0644",
              plist,
              systemCopy,
            ]);
            expect(installed.status, installed.stderr).toBe(0);
            const probed = [
              ...new Set([
                all.noGui.find((d) => d === "gui/0"),
                all.noGui.find((d) => d !== "gui/0"),
              ]),
            ];
            expect(probed.filter(Boolean).length, all.noGui.join(" ")).toBeGreaterThan(0);
            for (const domain of probed.filter((d): d is string => Boolean(d))) {
              refusedGui.push(domain);
              const refused = sudo(["/bin/launchctl", "bootstrap", domain, systemCopy]);
              expect(refused.status, `${domain}: ${refused.stderr}`).toBe(125);
            }
          }

          // launchd itself refuses the label in user/<uid> while it is in
          // gui/<uid> (measured: exit 5), so that duplicate cannot be made.
          expect(launchctl(["bootstrap", `user/${uid}`, background]).status).not.toBe(0);

          if (ROOT_PROOFS) {
            // A duplicate launchd does allow: a system-domain copy beside it.
            const system = sudo(["/bin/launchctl", "bootstrap", "system", systemCopy]);
            expect(system.status, system.stderr).toBe(0);
            const twice = check(label, plist, uid, job.ProgramArguments, { asRoot: true });
            expect(twice.code, twice.detail).toBe("LAUNCH_LOADED_TWICE");
            expect(twice.unusual).toEqual({ system: 0, [`gui/${uid}`]: 0 });
            sudo(["/bin/launchctl", "bootout", `system/${label}`]);
          }

          // Alone in user/<uid>: loaded once, in a non-GUI domain.
          expect(launchctl(["bootout", `gui/${uid}/${label}`]).status).toBe(0);
          const user = launchctl(["bootstrap", `user/${uid}`, background]);
          expect(user.status, user.stderr).toBe(0);
          expect(check(label, background, uid, job.ProgramArguments).code).toBe(
            "LAUNCH_NOT_SIDECAR_GUI_DOMAIN",
          );
        } finally {
          launchctl(["bootout", `user/${uid}/${label}`]);
          launchctl(["bootout", `gui/${uid}/${label}`]);
          if (ROOT_PROOFS) {
            for (const domain of refusedGui)
              sudo(["/bin/launchctl", "bootout", `${domain}/${label}`]);
            sudo(["/bin/launchctl", "bootout", `system/${label}`]);
            sudo(["/bin/rm", "-f", systemCopy]);
          }
        }
        for (const domain of [`gui/${uid}`, `user/${uid}`, "system"]) {
          expect(launchctl(["print", `${domain}/${label}`]).status, domain).not.toBe(0);
        }
        expect(readFileSync(plist, "utf8")).toContain(label);
      },
      HOST_PROOF_TIMEOUT,
    );

    it(
      "refuses a stale live job: the plist at the loaded path replaced by the valid definition after the bootstrap",
      () => {
        const uid = guiSession();
        const label = `dev.tps.reachy-voice.stale-${process.pid}`;
        const valid = [built(), ...derivedChain()];
        const socketAt = valid.indexOf("--socket") + 1;
        const stale: [string, string[]][] = [
          ["another program", ["/usr/bin/true", ...valid.slice(1)]],
          [
            "another argument",
            valid.map((arg, i) => (i === socketAt ? "/tmp/elsewhere.sock" : arg)),
          ],
        ];
        // Never started: no RunAtLoad, no KeepAlive, no other trigger.
        const definition = (args: string[]) => ({
          Label: label,
          ProgramArguments: args,
          RunAtLoad: false,
          KeepAlive: false,
        });
        const plist = join(scratch, `${label}.plist`);
        try {
          for (const [name, args] of stale) {
            writePlist(plist, definition(args));
            const loaded = bootstrap(`gui/${uid}`, plist);
            expect(loaded.status, `${name}: ${loaded.stderr}`).toBe(0);
            // The valid definition now sits at the path launchd loaded from.
            writePlist(plist, definition(valid));
            const live = launchctl(["print", `gui/${uid}/${label}`]).stdout;
            expect(live, name).toContain(`\tpath = ${plist}\n`);
            expect(live, name).toContain(`\tprogram = ${args[0]}\n`);

            const refused = check(label, plist, uid, valid);
            expect(refused.code, `${name}: ${refused.detail}`).toBe("LAUNCH_LIVE_JOB_DIFFERS");
            // The path check and the plist on disk alone pass this state.
            const unchecked = check(label, plist, uid, valid, { skipLive: true });
            expect(unchecked.domain, `${name}: ${unchecked.detail}`).toBe(`gui/${uid}`);

            // The RUNBOOK's remedy: boot it out and bootstrap again.
            expect(launchctl(["bootout", `gui/${uid}/${label}`]).status, name).toBe(0);
            const again = bootstrap(`gui/${uid}`, plist);
            expect(again.status, `${name}: ${again.stderr}`).toBe(0);
            const fixed = check(label, plist, uid, valid);
            expect(fixed.domain, `${name}: ${fixed.detail}`).toBe(`gui/${uid}`);
            expect(launchctl(["bootout", `gui/${uid}/${label}`]).status, name).toBe(0);
          }
        } finally {
          launchctl(["bootout", `gui/${uid}/${label}`]);
        }
        expect(launchctl(["print", `gui/${uid}/${label}`]).status).not.toBe(0);
      },
      HOST_PROOF_TIMEOUT,
    );
  },
);
