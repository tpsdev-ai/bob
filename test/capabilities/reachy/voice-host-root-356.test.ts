// bob#356: scripts/voice-host.sh as it is, as root, with its real paths, on a Mac that is thrown away afterwards
// (GitHub's). It makes the account and the group of the RUNBOOK's step 1 and a version from before, so it runs
// with BOB_VOICE_HOST_PROOFS=1 only. Stand-ins in the folder: the wheel, the speech-to-text program, the voice,
// the models and the list of the microphones. The sidecar's account does not log in at the screen, so `start` ends
// there. Its lines that would then load the jobs, ask whether the job runs, and read the log, are tried here on
// their own.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { checkout, ROOT, run, sha256 } from "./voice-host-checkout.js";
import { SPEAKERPHONE, VOICE } from "./voice-host-mac.js";

const LIMIT = 300_000;
const BOB = "/usr/local/libexec/bob";
const STATE = "/usr/local/var/bob/reachy-voice";
const PLIST = `/Library/LaunchDaemons/${VOICE}.plist`;

describe.skipIf(process.platform !== "darwin" || process.env.BOB_VOICE_HOST_PROOFS !== "1")(
  "voice-host.sh as root on a Mac (bob#356, BOB_VOICE_HOST_PROOFS)",
  () => {
    let at = "";
    const env = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };
    const root = (command: string) => run(["sudo", "-n", "sh", "-c", command], env, LIMIT);
    const done = (command: string) => {
      const { code, text } = root(command);
      expect([command, code, text]).toEqual([command, 0, expect.any(String)]);
      return text;
    };
    const script = (...words: string[]) =>
      run(["sudo", "-n", "sh", join(ROOT, "scripts/voice-host.sh"), ...words], env, LIMIT);
    const owners = 'stat -f "%N %Su:%Sg %Sp"';
    /** The installed files and the plist with owner, mode and sum, and where the loaded job is from. */
    const before = () =>
      done(
        `find ${BOB} ${PLIST} -exec ${owners} {} +; find ${BOB} ${PLIST} -type f -exec shasum {} +; launchctl print system/${VOICE} | grep "path = "`,
      );

    /** What macOS has on the sidecar's account and the group. */
    const accounts = () =>
      done("dscl . -read /Users/jarvis-sidecar && dscl . -read /Groups/jarvis-voice");

    beforeAll(() => {
      at = realpathSync(mkdtempSync(join(tmpdir(), "bob-voice-root-")));
      const runbook = readFileSync(join(ROOT, "sidecar/reachy-voice/RUNBOOK.md"), "utf8");
      const account =
        runbook.split("\n## 1. ")[1]?.split("```sh\n")[1]?.split("```")[0] ?? "exit 99";
      const names = {
        AGENT_USER: userInfo().username,
        SIDECAR_USER: "jarvis-sidecar",
        VOICE_GROUP: "jarvis-voice",
      };
      const made = run(["sh", "-e", "-c", account], { ...env, ...names });
      expect(made.code, made.text).toBe(0);
      // Only root may change the folders above, as on a Mac on which nobody changed that.
      done("mkdir -p /usr/local/libexec /usr/local/var");
      done(
        "for d in /usr/local /usr/local/libexec /usr/local/var; do chown root:wheel $d; chmod -N $d; chmod 755 $d; done",
      );
      writeFileSync(
        join(at, "old.plist"),
        `<plist version="1.0"><dict><key>Label</key><string>${VOICE}</string><key>UserName</key><string>jarvis-sidecar</string>
<key>ProgramArguments</key><array><string>/bin/sleep</string><string>3600</string></array><key>RunAtLoad</key><true/></dict></plist>\n`,
      );
      done(`mkdir -p ${BOB}/reachy-voice ${BOB}/piper && echo V1 >${BOB}/reachy-voice/sidecar.py`);
      done(
        `install -o root -g wheel -m 644 ${at}/old.plist ${PLIST} && launchctl bootstrap system ${PLIST}`,
      );
    }, LIMIT);
    it(
      "installs over the version from before, asks for the login, installs again, and goes back",
      () => {
        const made = checkout(at);
        writeFileSync(
          join(made.from, "microphone.py"),
          `import sys\nsys.stdout.buffer.write(${JSON.stringify(JSON.stringify(SPEAKERPHONE))}.encode() + b"\\n")\n`,
        );
        const folder = made.prepare("folder");
        expect(folder.code, folder.text).toBe(0);
        const sum = sha256(readFileSync(join(at, "folder/SHA256SUMS")));
        const v1 = before();
        const people = accounts();
        expect(v1).toContain(`path = ${PLIST}`);

        expect(script("install", join(at, "folder"), "0".repeat(64))).toMatchObject({ code: 1 });
        expect(before()).toBe(v1);
        for (const time of ["first", "second"]) {
          const { code, text } = script("install", join(at, "folder"), sum);
          expect([time, code, text]).toEqual([
            time,
            0,
            expect.stringContaining("Installed. When "),
          ]);
          expect(done(`find ${BOB} ! -user root -o ! -group wheel -o -perm +022`)).toBe("");
          expect(done(`cat ${BOB}/v1/reachy-voice/sidecar.py`)).toBe("V1\n");
          expect(done(`cat ${BOB}/reachy-voice/microphone.record`)).toBe(`${SPEAKERPHONE.uid}\n`);
          expect(done(`cat ${STATE}/agent-user`)).toBe(`${userInfo().username}\n`);
          expect(done(`cd ${STATE} && ${owners} work run log agent-user`)).toBe(
            "work jarvis-sidecar:staff drwx------\nrun jarvis-sidecar:jarvis-voice drwxr-x---\n" +
              "log jarvis-sidecar:staff drwx------\nagent-user root:wheel -rw-r--r--\n",
          );
          expect(root(`launchctl print system/${VOICE}`).code).toBe(113);
          expect(script("start")).toMatchObject({
            code: 1,
            err: expect.stringContaining("macOS shows no login of jarvis-sidecar at the screen"),
          });
        }
        const held = `exec 9</var/root; lockf -s -t 0 9 && sh ${join(ROOT, "scripts/voice-host.sh")} start`;
        expect(root(held)).toMatchObject({
          code: 1,
          err: expect.stringContaining("another install, start or back is still at work"),
        });
        // The script's own lines: its command that loads a job, with a job file of root's next to the real ones
        // and in the runner's login at the screen; then on a log in the folder of the sidecar's account (0700),
        // and on a job that runs.
        const own = readFileSync(join(ROOT, "scripts/voice-host.sh"), "utf8");
        const load =
          /^ *(launchctl bootstrap "gui\/\$uid" "[^"]*") \|\|$/m.exec(own)?.[1] ?? "exit 99";
        const uid = userInfo().uid;
        const trial = (label: string) => {
          const plist = `${BOB}/reachy-voice/${label}.plist`;
          writeFileSync(
            join(at, "trial.plist"),
            `<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>/bin/sleep</string><string>3600</string></array></dict></plist>\n`,
          );
          done(`install -o root -g wheel -m 644 ${at}/trial.plist ${plist}`);
          return plist;
        };
        const plist = trial("bob.trial");
        done(`BOB=${BOB} uid=${uid} label=bob.trial; ${load}`);
        expect(done(`launchctl print gui/${uid}/bob.trial`)).toContain(`\tpath = ${plist}\n`);
        // Why the command does not name the usual path. Where macOS 27 or later takes that one, this fails, and
        // the script can name it again.
        const usual = trial("bob.usual");
        const mac = Number(done("sw_vers -productVersion").split(".")[0]);
        const { code: loads } = root(`launchctl bootstrap gui/${uid} ${usual}`);
        expect([mac, loads]).toEqual([mac, mac < 27 ? 0 : 5]);
        done(`rm ${plist} ${usual}`);
        const runs = /^runs\(\) .*$/m.exec(own)?.[0] ?? "exit 99";
        const log = /^ *last=.*$/m.exec(own)?.[0] ?? "exit 99";
        done(`sudo -u jarvis-sidecar sh -c 'printf "first\\nlast\\n" >${STATE}/log/sidecar.log'`);
        const names = `WHO=jarvis-sidecar; STATE=${STATE}`;
        expect(done(`${names}\n${log}\necho "$last"`)).toBe("last\n");
        const back = script("back");
        expect([back.code, back.text]).toEqual([0, expect.stringContaining("Back: ")]);
        expect(before()).toBe(v1);
        expect(accounts()).toBe(people);
        done(`BREAK='\n'\n${runs}\nruns "$(launchctl print system/${VOICE})"`);
        expect(script("back").code).toBe(1);
      },
      LIMIT,
    );

    afterAll(() => {
      root(`launchctl bootout system/${VOICE}`);
      for (const label of ["bob.trial", "bob.usual"]) {
        root(`launchctl bootout gui/${userInfo().uid}/${label}`);
      }
      rmSync(at, { recursive: true, force: true });
    });
  },
);
