// bob#356: scripts/voice-host.sh on a Mac in a temporary folder (voice-host-mac.ts says what is moved and what
// stands in). voice-host-root-356.test.ts runs it as root with the real paths, on GitHub's Mac.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { edit, executable, run, sha256, swap } from "./voice-host-checkout.js";
import {
  calls,
  GUI,
  installed,
  keep,
  ME,
  mac,
  machine,
  SPEAKERPHONE,
  STT,
  VOICE,
  withV1,
} from "./voice-host-mac.js";

const LIMIT = 120_000;
const text = (path: string) => readFileSync(path, "utf8");

describe.skipIf(process.platform !== "darwin")(
  "voice-host.sh on a Mac in a folder (bob#356)",
  () => {
    let at = "";
    let made: ReturnType<typeof mac>;
    let sum = "";
    /** The Mac as V1 left it. */
    let v1: string[] = [];
    /** What a whole `install` says, what it calls, and what it makes of that Mac. */
    let first = { code: null as number | null, out: "", err: "", calls: [] as string[] };
    let fresh: string[] = [];
    /** And what `start` makes of that, once the account has logged in. */
    let running: string[] = [];
    const write = (name: string, content: string) => writeFileSync(join(at, name), content);
    const script = (...words: string[]) =>
      run(["/bin/sh", join(at, "voice-host.sh"), ...words], {});
    const install = (typed = sum) => script("install", join(at, "folder"), typed);
    const login = () => mkdirSync(join(at, "launchd", GUI), { recursive: true });
    /** What launchd has, as <domain>/<label>. */
    const loaded = () =>
      run(["/bin/sh", "-c", `cd ${at}/launchd && find . -type f | sed 's|^./||' | sort`], {})
        .out.trim()
        .split("\n");

    beforeAll(() => {
      at = realpathSync(mkdtempSync(join(tmpdir(), "bob-voice-host-")));
      made = mac(at);
      sum = made.sum();
      withV1(at);
      keep(at, "v1");
      v1 = machine(at);
      const mark = ["/usr/bin/xattr", "-w", "com.apple.quarantine", "0081;0;x;"];
      expect(run([...mark, join(at, "folder/voice-launcher")], {}).text).toBe("");
      // Modes of the folder do not count.
      expect(run(["/bin/chmod", "-R", "700", join(at, "folder")], {}).text).toBe("");
      first = { ...install(), calls: calls(at) };
      fresh = machine(at);
      keep(at, "new");
      login();
      script("start");
      running = machine(at);
      keep(at, "running");
    }, LIMIT);
    beforeEach(() => {
      keep(at, "v1", "restore");
      for (const name of ["broken", "calls"]) rmSync(join(at, name), { force: true });
      write("calls", "");
    });
    afterAll(() => rmSync(at, { recursive: true, force: true }));

    const state = "mac/usr/local/var/bob/reachy-voice";
    const refusedCheck = "the new version is in place, but its check refuses it";

    it(
      "install puts each file of the folder in place, and keeps V1's job and its two folders",
      () => {
        keep(at, "new", "restore");
        const { code, out, err } = first;
        expect([code, err, out.split("\n")]).toEqual([
          ...[0, ""],
          [
            "Copying and checking the folder",
            "The microphone: 'Speakerphone'",
            `Installed. When ${ME} is logged in at this Mac's screen, type: sudo sh voice-host.sh start`,
            "",
          ],
        ]);
        const files = text(join(at, "folder/SHA256SUMS")).trim().split("\n");
        for (const [hash, path = ""] of files.map((line) => line.split("  "))) {
          expect([path, sha256(readFileSync(installed(at, path)))]).toEqual([path, hash]);
        }
        const record = installed(at, "reachy-voice/microphone.record");
        expect(text(record)).toBe(`${SPEAKERPHONE.uid}\n`);
        // Nothing else is there but V1's, and only the two programs can be started.
        const found = (words: string) =>
          run(["/bin/sh", "-c", `cd ${at}/mac/usr/local/libexec/bob && find . ${words} | sort`], {})
            .out;
        expect(found("-type f ! -path './v1/*'").trim().split("\n")).toHaveLength(files.length + 1);
        expect(found("! -type d -perm +111")).toBe("./stt/reachy-stt\n./voice-launcher\n");
        expect(found("-type d ! -perm 755 -o -type f ! -perm 644 ! -perm 755")).toBe("");
        expect(found("-type f -path './v1/*'").split("\n").filter(Boolean)).toEqual(
          [
            `${VOICE}.plist`,
            "piper/lib/old.py",
            "piper/piper",
            "reachy-voice/launch.py",
            "reachy-voice/sidecar.py",
          ].map((file) => `./v1/${file}`),
        );
        expect(text(installed(at, "v1/reachy-voice/sidecar.py"))).toBe(
          "V1 reachy-voice/sidecar.py\n",
        );
        expect(existsSync(join(at, `mac/Library/LaunchDaemons/${VOICE}.plist`))).toBe(false);
        expect(loaded()).toEqual([""]);
        const marks = run(["/usr/bin/xattr", "-r", join(at, "mac")], {});
        expect([marks.code, marks.out.includes("quarantine")]).toEqual([0, false]);
        // Owners need root, so here they are what the script asked for.
        const owners = first.calls.filter((call) => call.startsWith("chown "));
        expect(owners).toEqual([
          `chown -R root:wheel ${installed(at, "new/copy")}`,
          `chown ${ME}:staff ${at}/${state}/work ${at}/${state}/log`,
          `chown ${ME}:jarvis-voice ${at}/${state}/run`,
        ]);
        for (const [part, mode] of [
          ["work", "drwx------"],
          ["log", "drwx------"],
          ["run", "drwxr-x---"],
        ]) {
          expect(fresh).toContain(`${state}/${part} ${mode}`);
        }
      },
      LIMIT,
    );

    it(
      "the same install again makes the same Mac: V1 is still the kept version, and loaded jobs are taken out",
      () => {
        keep(at, "running", "restore");
        expect(loaded()).toEqual([`${GUI}/${STT}`, `${GUI}/${VOICE}`]);
        const { code, err } = install();
        expect([code, err]).toEqual([0, ""]);
        expect(loaded()).toEqual([""]);
        rmSync(join(at, state, "run/stt.sock"));
        rmSync(join(at, "launchd/gui"), { recursive: true });
        mkdirSync(join(at, "launchd/gui"));
        expect(machine(at)).toEqual(fresh);
      },
      LIMIT,
    );

    /** Runs `install` after `change` of the folder, and puts the folder back. It has to stop with `said`, and V1
     *  has to be in place and loaded as before, with no copy left. */
    function refused(said: string, change: () => void, typed?: () => string) {
      const folder = join(at, "folder");
      run(["/bin/cp", "-Rpc", folder, join(at, "good")], {});
      change();
      const { code, err } = install(typed?.());
      rmSync(folder, { recursive: true });
      renameSync(join(at, "good"), folder);
      expect([code, err]).toEqual([1, expect.stringContaining(`Stopped: ${said}`)]);
      expect(err).toContain("What was in place still is, and runs as it did.");
      expect(machine(at)).toEqual(v1);
    }
    const inFolder = (path: string) => join(at, "folder", path);
    /** Makes SHA256SUMS anew for the folder as it is, and gives its sha256, as somebody who prepares a folder does. */
    const seal = () => {
      const list =
        "find . -type f ! -path ./SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256";
      const { out } = run(["/bin/sh", "-c", `cd ${at}/folder && ${list}`], {});
      writeFileSync(inFolder("SHA256SUMS"), out);
      return sha256(out);
    };
    const changedFile = (path: string) =>
      `${path} was changed, added or taken away after SHA256SUMS was made`;
    const noFile = "the folder has a link, an empty folder or another thing that is no file";

    it(
      "the folder is refused when a file was changed, added or taken away after the sums",
      () => {
        expect(seal()).toBe(sum); // the test's list is the script's
        const python = inFolder("reachy-voice/sidecar.py");
        const changed = changedFile("./reachy-voice/sidecar.py");
        refused(changed, () => writeFileSync(python, `${text(python)}\n`));
        const write = (path: string) => () => writeFileSync(inFolder(path), "");
        refused(changedFile("./.DS_Store"), write(".DS_Store"));
        refused(changedFile("./piper/lib/[2Jmore.py"), write("piper/lib/\u001b[2Jmore.py"));
        refused(changedFile("./piper/SHA256SUMS"), write("piper/SHA256SUMS"));
        const gone = "reachy-voice/reachy-stt.sb";
        refused(changedFile(`./${gone}`), () => rmSync(inFolder(gone)));
      },
      LIMIT,
    );

    it(
      "the folder is refused when its SHA256SUMS is not the one whose sha256 was typed",
      () => {
        const other = "the folder's SHA256SUMS is not the one with the sha256 that you typed";
        const python = inFolder("reachy-voice/sidecar.py");
        refused(other, () => {
          writeFileSync(python, "print('of somebody else')\n");
          seal();
        });
        refused(
          other,
          () => {},
          () => "0".repeat(64),
        );
        refused(
          other,
          () => {},
          () => "",
        );
        refused(other, () => rmSync(inFolder("SHA256SUMS")));
      },
      LIMIT,
    );

    it(
      "the folder is refused when it has a link, an empty folder or a pipe, also one that the sums miss",
      () => {
        const python = inFolder("reachy-voice/sidecar.py");
        refused(noFile, () => {
          renameSync(python, join(at, "elsewhere.py"));
          symlinkSync(join(at, "elsewhere.py"), python);
        });
        refused(noFile, () => symlinkSync("/etc/hosts", inFolder("piper/lib/more.py")));
        refused(noFile, () => {
          renameSync(inFolder("stt"), join(at, "elsewhere"));
          symlinkSync(join(at, "elsewhere"), inFolder("stt"));
        });
        rmSync(join(at, "elsewhere"), { recursive: true });
        refused(noFile, () => mkdirSync(inFolder("piper/lib/numpy")));
        refused(noFile, () => run(["/usr/bin/mkfifo", inFolder("piper/lib/pipe")], {}));
        // The list of files is right for this one: whoever reads the link gets the list.
        refused(noFile, () => {
          renameSync(inFolder("SHA256SUMS"), join(at, "sums"));
          symlinkSync(join(at, "sums"), inFolder("SHA256SUMS"));
        });
      },
      LIMIT,
    );

    /** A `cp` that does something to the folder before or after it copies. */
    const cp = (before: string, after: string) =>
      executable(join(at, "bin/cp"), `#!/bin/sh\n${before}\n/bin/cp "$@" || exit 1\n${after}\n`);

    it(
      "only the copy counts: a folder changed just before the copy is refused, and a later change changes nothing",
      () => {
        const change = `echo changed >>${inFolder("reachy-voice/sidecar.py")}`;
        refused(changedFile("./reachy-voice/sidecar.py"), () => cp(change, ""));
        cp("", change);
        const before = text(inFolder("reachy-voice/sidecar.py"));
        const { code, err } = install();
        rmSync(join(at, "bin/cp"));
        expect(text(inFolder("reachy-voice/sidecar.py"))).toBe(`${before}changed\n`);
        writeFileSync(inFolder("reachy-voice/sidecar.py"), before);
        expect([code, err]).toEqual([0, ""]);
        expect(machine(at)).toEqual(fresh);
      },
      LIMIT,
    );

    it(
      "a folder whose plist is not what its launch.py makes on this Mac is refused",
      () => {
        const other = "the folder was made for another Python than this Mac's";
        let now = "";
        for (const [label, from, to] of [
          [VOICE, "bin/python3.9<", "bin/python3.11<"],
          [STT, "<integer>384<", "<integer>438<"],
        ] as const) {
          const change = () => {
            edit(inFolder(`reachy-voice/${label}.plist`), from, to);
            now = seal();
          };
          refused(other, change, () => now);
        }
      },
      LIMIT,
    );

    const microphones = (...lines: object[]) =>
      write("microphones", lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    it(
      "the record is the one usable USB microphone; with none or two, install stops",
      () => {
        const builtIn = { ...SPEAKERPHONE, uid: "built-in", transport: "bltn" };
        const slow = { ...SPEAKERPHONE, uid: "slow", usable: false };
        const none =
          "there is no USB microphone that the sidecar can use: plug the speakerphone in";
        refused(none, () => microphones());
        refused(none, () => microphones(builtIn, slow));
        refused("there is more than one USB microphone: unplug", () =>
          microphones(SPEAKERPHONE, { ...SPEAKERPHONE, uid: "camera" }),
        );
        refused("the list of the microphones cannot be read", () => write("microphones", "x\n"));
        refused("macOS does not list its microphones", () => rmSync(join(at, "microphones")));
        microphones(builtIn, slow, SPEAKERPHONE);
        const { code, err } = install();
        microphones(SPEAKERPHONE);
        expect([code, err]).toEqual([0, ""]);
        expect(machine(at)).toEqual(fresh);
      },
      LIMIT,
    );

    it(
      "bob's account is recorded from the group when there is no record, and only when it is the one other member",
      () => {
        const record = join(at, state, "agent-user");
        rmSync(record);
        v1 = machine(at);
        const group = (members: string) => () => write("group", members);
        for (const members of [
          `GroupMembership: ${ME}\n`,
          "GroupMembership: agent-a\n",
          `GroupMembership: ${ME} ${ME} agent-a\n`,
          `GroupMembership: ${ME} agent-a agent-b\n`,
          "No such key: GroupMembership\n",
          "",
        ]) {
          refused("the group jarvis-voice has to have", group(members));
        }
        group(`GroupMembership: agent-b ${ME}\n`)();
        expect(install().code).toBe(0);
        expect(text(record)).toBe("agent-b\n");
        // A record that is there stays.
        group(`GroupMembership: agent-c ${ME}\n`)();
        expect(install().code).toBe(0);
        expect(text(record)).toBe("agent-b\n");
        writeFileSync(record, "agent-a\n");
        expect(machine(at)).toEqual(fresh);
        group(`GroupMembership: ${ME} agent-a\n`)();
        keep(at, "v1", "restore");
        v1 = machine(at);
      },
      LIMIT,
    );

    it(
      "nothing is done where another account may change a folder above, without root, or for other words",
      () => {
        const root = join(at, "mac/usr/local/libexec");
        const stopped = (said: string, words: string[]) => {
          const { code, err } = script(...words);
          expect([words, code, err]).toEqual([words, 1, `Stopped: ${said}\n`]);
        };
        const whole = ["install", join(at, "folder"), sum];
        const everybody = (path: string) =>
          `not only root may change ${path}: send this line to the person who made the folder.`;
        const aside = `${root}-aside`;
        for (const [make, unmake] of [
          [`mv ${root} ${aside}; ln -s ${aside} ${root}`, `unlink ${root}; mv ${aside} ${root}`],
          [`chmod g+w ${root}`, `chmod g-w ${root}`],
          [`chmod +a 'everyone allow add_file' ${root}`, `chmod -N ${root}`],
        ] as const) {
          run(["/bin/sh", "-c", make], made.env);
          for (const words of [whole, ["start"], ["back"]]) stopped(everybody(root), words);
          run(["/bin/sh", "-c", unmake], made.env);
        }
        // On a Mac without the folders, none is made where that link leads.
        const own = installed(at, "");
        const command = `mkdir ${aside}; mv ${own} ${at}/own; rmdir ${root}; ln -s ${aside} ${root}`;
        expect(run(["/bin/sh", "-e", "-c", command], made.env).code).toBe(0);
        for (const words of [whole, ["start"], ["back"]]) stopped(everybody(root), words);
        expect(readdirSync(aside)).toEqual([]);
        const again = `unlink ${root}; mv ${aside} ${root}; mv ${at}/own ${own}`;
        expect(run(["/bin/sh", "-e", "-c", again], made.env).code).toBe(0);
        stopped("give the whole path of the folder, from / on.", ["install", "folder", sum]);
        stopped(`there is no folder ${at}/none: type the command again with the right path.`, [
          ...["install", `${at}/none`, sum],
        ]);
        const use = "use install <folder> <sha256>, start, or back.";
        for (const words of [[], ["install", at], ["start", "now"], ["check"], ["back", ""]]) {
          stopped(use, words);
        }
        write("uid", "501\n");
        for (const words of [whole, ["start"], ["back"]]) stopped("run this with sudo.", words);
        write("uid", "0\n");
        expect(machine(at)).toEqual(v1);
        expect(calls(at)).toEqual([""]);
      },
      LIMIT,
    );

    it(
      "when launchctl does not say whether V1's job is loaded, or the job does not end, V1 stays in place",
      () => {
        for (const [broken, status, said] of [
          [`print system/${VOICE}`, 5, `macOS does not say whether system/${VOICE} is loaded (5)`],
          [
            `print system/${VOICE}`,
            125,
            `macOS does not say whether system/${VOICE} is loaded (125)`,
          ],
          ["bootout", 5, `system/${VOICE} does not end: restart this Mac`],
        ] as const) {
          write("broken", broken);
          write("status", `${status}`);
          const { code, err } = install();
          rmSync(join(at, "broken"));
          expect([broken, code, err]).toEqual([
            broken,
            1,
            expect.stringContaining(`Stopped: ${said}`),
          ]);
          // Only the empty folder for the kept version has been made.
          const left = machine(at).filter((line) => !line.includes("/v1.cut "));
          expect(left).toEqual(v1);
          expect(loaded()).toEqual([`system/${VOICE}`]);
        }
        const { code, err } = install();
        expect([code, err]).toEqual([0, ""]);
        expect(machine(at)).toEqual(fresh);
      },
      LIMIT,
    );

    const ROOTS = `[ "$(id -u)" = 0 ] || stop "run this with sudo."`;
    /** The commands that change something outside `new`, which each run empties, as bash names them. */
    const CHANGES = "mv*|mkdir*|rm*|cp*|chown*|chmod*|launchctl\\ boot*|:*";
    /** Kills the script before its change number `n`. Without one it says at its end how many there were. */
    const cut = (n: number) =>
      made.script((source) =>
        swap(
          source,
          ROOTS,
          `set -T; n=0; trap 'case $BASH_COMMAND in ${CHANGES}) n=$((n+1)); [ $n -ne ${n} ] || { echo CUT; kill -9 $$; } ;; esac' DEBUG\n` +
            `trap 'ended $?; echo CHANGES $n' EXIT\n${ROOTS}`,
        ),
      );
    const noneBack = "Stopped: there is nothing to put back: no new version is in place.\n";
    const notWhole =
      "Stopped: the new version is not in place as a whole: type the install command first.\n";
    const noLogin = `Stopped: macOS shows no login of ${ME} at the screen: log it in there, and then type the same command again.\n`;
    /** Runs the script with each cut, from the Mac that is kept as `from`, and `after` each. */
    function eachCut(
      from: string,
      words: string[],
      least: number,
      after: (n: number, last: boolean) => void,
    ) {
      cut(0);
      keep(at, from, "restore");
      const whole = script(...words);
      const changes = Number(whole.out.split("CHANGES ")[1]);
      expect([whole.code, changes]).toEqual([0, expect.any(Number)]);
      expect(changes).toBeGreaterThanOrEqual(least);
      for (let n = 1; n <= changes; n += 1) {
        keep(at, from, "restore");
        cut(n);
        const { code, out, err } = script(...words);
        made.script();
        expect([n, code, out, err]).toEqual([n, null, expect.stringMatching(/CUT\n$/), ""]);
        after(n, n === changes);
      }
    }

    it(
      "an install that was cut at any change: start refuses, and the same install again ends as a whole one",
      () => {
        // Without the record of bob's account, so that its change is one of them.
        keep(at, "v1", "restore");
        rmSync(join(at, state, "agent-user"));
        keep(at, "no-record");
        eachCut("no-record", ["install", join(at, "folder"), sum], 28, (n, last) => {
          // The last change takes the emptied copy away, and the install is through before it.
          expect([n, script("start").err]).toEqual([n, last ? noLogin : notWhole]);
          const { code, err } = install();
          expect([n, code, err]).toEqual([n, 0, ""]);
          expect([n, machine(at)]).toEqual([n, fresh]);
        });
      },
      LIMIT,
    );

    it(
      "an install that was cut at any change: back makes the Mac as V1 left it, with V1's job loaded",
      () => {
        const moved = new Set<string>();
        eachCut("v1", ["install", join(at, "folder"), sum], 26, (n) => {
          const { code, err } = script("back");
          moved.add(`${code} ${err}`);
          expect([n, machine(at)]).toEqual([n, v1]);
        });
        expect([...moved]).toEqual([`1 ${noneBack}`, "0 "]);
      },
      LIMIT,
    );

    /** What `start` calls of launchctl and what it says, from the Mac as it is. */
    const start = () => {
      write("calls", "");
      const { code, out, err } = script("start");
      const loads = calls(at).filter((call) => call.startsWith("launchctl bootstrap "));
      return [code, out, err, loads.map((call) => call.split("/").at(-1))];
    };
    const green =
      "Started: both jobs are loaded, and their check is green. Go on with step 7 of the RUNBOOK.\n";

    it(
      "start loads the jobs that are not loaded, once the account has logged in, and only then",
      () => {
        keep(at, "new", "restore");
        expect(start()).toEqual([1, "", noLogin, []]);
        expect(machine(at)).toEqual(fresh);
        login();
        expect(start()).toEqual([0, green, "", [`${VOICE}.plist`, `${STT}.plist`]]);
        expect(loaded()).toEqual([`${GUI}/${STT}`, `${GUI}/${VOICE}`]);
        expect(machine(at)).toEqual(running);
        expect(start()).toEqual([0, green, "", []]);
        for (const label of [VOICE, STT]) {
          rmSync(join(at, "launchd", GUI, label));
          expect(start()).toEqual([0, green, "", [`${label}.plist`]]);
          expect(machine(at)).toEqual(running);
        }
      },
      LIMIT,
    );

    it(
      "start says what is wrong when a job does not load, the sidecar does not stay, or the check refuses",
      () => {
        keep(at, "new", "restore");
        login();
        write("broken", "bootstrap");
        write("status", "5");
        const log = `Stopped: macOS did not load ${VOICE} (see the line above): log ${ME} out and in again`;
        expect(start()).toEqual([1, "", expect.stringContaining(log), [`${VOICE}.plist`]]);
        rmSync(join(at, "broken"));
        // launchd takes the plist, and the job is not there.
        write("broken", "bootstrap");
        write("status", "0");
        const gone = `Stopped: ${refusedCheck} (launch.py --check: LAUNCH_NOT_LOADED: `;
        expect(start()).toMatchObject([1, "", expect.stringContaining(gone), { length: 2 }]);
        rmSync(join(at, "broken"));
        // The jobs are loaded and the check is green, but launchd does not say that the sidecar runs.
        const logFile = join(at, state, "log/sidecar.log");
        for (const [now, lines, last] of [
          ["spawn scheduled", "first\n\u001b[31mVOICE_PIPER é\u0007\n", "[31mVOICE_PIPER "],
          ["not running", "", ""],
          // At most the last 400 bytes are read, and nothing of what is no file.
          ["not running", `${"a".repeat(500)}\n`, "a".repeat(399)],
          ["not running", null, ""],
          ["spawn scheduled", undefined, ""],
        ] as const) {
          keep(at, "new", "restore");
          login();
          write("state", now);
          if (lines === null) run(["/usr/bin/mkfifo", logFile], {});
          else if (lines !== undefined) writeFileSync(logFile, lines);
          const { code, err } = script("start");
          write("state", "running");
          const said = `Stopped: the sidecar does not keep running, and the last line of its log is "${last}": send`;
          expect([now, code, err]).toEqual([now, 1, expect.stringContaining(said)]);
        }
        keep(at, "new", "restore");
        login();
        // This refusal names a job, too.
        writeFileSync(join(at, "mac/Library/LaunchAgents", `${VOICE}.plist`), "");
        const refusal = `Stopped: ${refusedCheck} (launch.py --check: LAUNCH_`;
        expect(start()).toEqual([1, "", expect.stringContaining(refusal), []]);
      },
      LIMIT,
    );

    it(
      "install stops when the check refuses the new version; start then asks for install, and back works",
      () => {
        const own = join(at, "mac/Library/LaunchAgents", `${VOICE}.plist`);
        writeFileSync(own, "");
        const { code, err } = install();
        expect([code, err]).toEqual([
          1,
          expect.stringContaining(`Stopped: ${refusedCheck} (launch.py --check: LAUNCH_`),
        ]);
        expect(script("start").err).toBe(notWhole);
        rmSync(own);
        keep(at, "refused");
        expect(script("back").code).toBe(0);
        expect(machine(at)).toEqual(v1);
        keep(at, "refused", "restore");
        expect(install().code).toBe(0);
        expect(machine(at)).toEqual(fresh);
      },
      LIMIT,
    );

    it(
      "back takes the running version out, from any cut, and install puts it in again",
      () => {
        keep(at, "v1", "restore");
        login();
        const before = machine(at);
        keep(at, "new", "restore");
        login();
        const whole = machine(at);
        let runs = 0;
        eachCut("running", ["back"], 16, (n, last) => {
          keep(at, "cut");
          // Until the first part moves, the new version is in place as a whole, and start loads its jobs again.
          const again = script("start");
          if (again.code === 0) {
            runs += 1;
            expect(machine(at)).toEqual(running);
          } else expect([n, again.err]).toEqual([n, notWhole]);
          keep(at, "cut", "restore");
          const { code, err } = script("back");
          expect([n, code, err]).toEqual([n, ...(last ? [1, noneBack] : [0, ""])]);
          expect([n, machine(at)]).toEqual([n, before]);
          keep(at, "cut", "restore");
          expect(install()).toMatchObject({ code: 0, err: "" });
          // Who takes the socket away is launchd; here it can be left from the jobs that ran.
          expect([n, machine(at).filter((line) => !line.includes("/stt.sock "))]).toEqual([
            n,
            whole,
          ]);
        });
        expect(runs).toBeGreaterThan(0);
      },
      LIMIT,
    );

    it(
      "start can be cut and typed again",
      () => {
        keep(at, "new", "restore");
        login();
        keep(at, "logged-in");
        eachCut("logged-in", ["start"], 2, () => {
          expect(script("start")).toMatchObject({ code: 0, out: green, err: "" });
          expect(machine(at)).toEqual(running);
        });
      },
      LIMIT,
    );

    it(
      "on a Mac without a version from before, install makes the folders, and back takes the new one out",
      () => {
        const own = [installed(at, ""), join(at, state)];
        for (const folder of own) rmSync(folder, { recursive: true });
        rmSync(join(at, `mac/Library/LaunchDaemons/${VOICE}.plist`));
        rmSync(join(at, `launchd/system/${VOICE}`));
        expect(script("back")).toMatchObject({ code: 1, err: noneBack });
        const empty = machine(at);
        expect(install().code).toBe(0);
        expect(machine(at)).toEqual(fresh.filter((line) => !line.includes("/bob/v1/")));
        expect(script("back")).toMatchObject({ code: 0, err: "" });
        expect(readdirSync(installed(at, ""))).toEqual([]);
        for (const folder of own) rmSync(folder, { recursive: true });
        expect(machine(at)).toEqual(empty);
      },
      LIMIT,
    );

    it(
      "back puts V1 in place whatever the sidecar's account left where the socket was",
      () => {
        keep(at, "new", "restore");
        const socket = join(at, state, "run/stt.sock");
        mkdirSync(socket);
        expect(script("back")).toMatchObject({ code: 0, err: "" });
        rmSync(socket, { recursive: true });
        expect(machine(at)).toEqual(v1);
      },
      LIMIT,
    );

    it(
      "back says what to do when V1's job does not load, and typed again it loads it",
      () => {
        keep(at, "new", "restore");
        write("broken", "bootstrap system");
        write("status", "5");
        const said =
          "Stopped: the version from before is back, but its job did not start (see the line above): ";
        expect(script("back")).toMatchObject({ code: 1, err: `${said}restart this Mac.\n` });
        rmSync(join(at, "broken"));
        expect(script("back")).toMatchObject({ code: 0, err: "" });
        expect(machine(at)).toEqual(v1);
      },
      LIMIT,
    );
  },
);
