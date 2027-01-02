// bob#356: scripts/voice-host.sh on a Mac in a temporary folder (voice-host-mac.ts says what is moved and what
// stands in). voice-host-root-356.test.ts runs it as root with the real paths, on GitHub's Mac.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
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
    /** Runs `during` with these lines of shell in front of the program `name`, when the script calls it. */
    function inFront<T>(name: string, lines: string, during: () => T): T {
      const path = join(at, "front", name);
      executable(path, `#!/bin/sh\nPATH=${made.env.PATH}\n${lines}\nexec ${name} "$@"\n`);
      try {
        return during();
      } finally {
        rmSync(path);
      }
    }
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
    const refusedCheck = "the new version is in place, but its check is not green";

    it(
      "install puts each file that SHA256SUMS lists in place, and keeps V1's job and its two folders",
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
        expect(text(record)).toBe(`${SPEAKERPHONE.uid}\n`); // made here; no sum lists it
        // Nothing else is there but V1's files, and only the two programs have a mode with x.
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
      "the same install again makes the same Mac, but for the login and a socket: V1 is still the kept version, and loaded jobs are taken out",
      () => {
        keep(at, "running", "restore");
        expect(loaded()).toEqual([`${GUI}/${STT}`, `${GUI}/${VOICE}`]);
        const { code, err } = install();
        expect([code, err]).toEqual([0, ""]);
        expect(loaded()).toEqual([""]);
        // Two differences that stay: the socket of the job that ran, and the login.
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
      "a folder that is refused for a file, for the typed sum or for a link ran nothing: a changed launch.py and microphone.py leave no file",
      () => {
        const programs = ["launch.py", "microphone.py"].map((file) => `reachy-voice/${file}`);
        const own = programs.map((path) => text(inFolder(path)));
        const ran = join(at, "ran");
        const change = () => {
          for (const [n, path] of programs.entries())
            writeFileSync(inFolder(path), `open("${ran}", "a").write("${n}")\n${own[n]}`);
        };
        refused(changedFile("./reachy-voice/launch.py"), change);
        // Two more folders with the right list: for the first one the sum from before is typed.
        const typed = "the folder's SHA256SUMS is not the one with the sha256 that you typed";
        refused(typed, () => {
          change();
          seal();
        });
        let now = "";
        const link = () => {
          change();
          now = seal();
          symlinkSync("/etc/hosts", inFolder("piper/lib/more.py"));
        };
        refused(noFile, link, () => now);
        expect(readdirSync(at)).not.toContain("ran");
        // With the right sums they run: launch.py for the two plists and at the end, microphone.py in between.
        change();
        const { code, err } = install(seal());
        for (const [n, path] of programs.entries()) writeFileSync(inFolder(path), own[n] ?? "");
        expect([code, err, seal()]).toEqual([0, "", sum]);
        expect(text(ran)).toBe("0010");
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
        const none = "the folder's SHA256SUMS cannot be read (see the line above)";
        refused(none, () => rmSync(inFolder("SHA256SUMS")));
      },
      LIMIT,
    );

    it(
      "the folder is refused when a program that checks it does its work, or a part of it, and fails",
      () => {
        const listed = "the copy's files cannot be listed (see the line above)";
        const all = "find . -type f ! -path ./SHA256SUMS";
        for (const [name, lines, said, file] of [
          // This list misses the same file as the sums.
          [
            "find",
            `case "$*" in *SUMS*) ${all} ! -name more.py -print0; exit 1 ;; esac`,
            listed,
            1,
          ],
          [
            "shasum",
            '[ $# != 2 ] || { shasum "$@"; exit 1; }',
            "the folder's SHA256SUMS cannot be read",
          ],
          ["shasum", '[ $# = 2 ] || { shasum "$@"; exit 1; }', listed],
          ["diff", "exit 2", "the copy cannot be compared with SHA256SUMS"],
        ] as const) {
          const change = () => {
            if (file) writeFileSync(inFolder("piper/lib/more.py"), "");
          };
          inFront(name, lines, () => refused(said, change));
        }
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

    it(
      "only the copy counts: a folder changed just before the copy is refused, and a later change changes nothing",
      () => {
        const change = `echo changed >>${inFolder("reachy-voice/sidecar.py")}`;
        inFront("cp", change, () => refused(changedFile("./reachy-voice/sidecar.py"), () => {}));
        const before = text(inFolder("reachy-voice/sidecar.py"));
        const mode = `/usr/bin/stat -f %Sp ${installed(at, "new")} >${at}/mode`;
        const { code, err } = inFront("cp", `${mode}\ncp "$@"\n${change}\nexit 0`, () => install());
        expect(text(join(at, "mode"))).toBe("drwx------\n"); // only its owner can enter it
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
        const other =
          "it is not confirmed that the folder's launch.py makes the folder's plists on this Mac";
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
      "bob's account is recorded from the group when its record is empty, and only when it is the one other member",
      () => {
        const record = join(at, state, "agent-user");
        const group = (members: string) => () => write("group", members);
        // A record that cannot be looked at, or read, stays as it is, and V1 too.
        group(`GroupMembership: agent-c ${ME}\n`)();
        for (const [name, lines, said] of [
          [
            "stat",
            "echo busy >&2",
            `macOS does not say whether ${record} is there (busy): restart`,
          ],
          ["cat", 'cat "$1"', `${record} cannot be read: restart`],
        ] as const) {
          const fail = `case $1 in */agent-user) ${lines}; exit 1 ;; esac`;
          const { code, err } = inFront(name, fail, () => install());
          expect([name, code, err]).toEqual([name, 1, expect.stringContaining(`Stopped: ${said}`)]);
          expect([name, machine(at)]).toEqual([name, v1]);
        }
        // An empty record counts as none.
        writeFileSync(record, "");
        v1 = machine(at);
        const has = (names: string) =>
          `in the group jarvis-voice macOS has: ${names}. It has to have ${ME} and bob's account, and nobody else: correct the group, and type the same command again.`;
        const silent = (said: string) =>
          `macOS does not say who is in the group jarvis-voice (${said}): restart this Mac, and type the same command again.`;
        for (const [members, said] of [
          [`GroupMembership: ${ME}\n`, has(ME)],
          ["GroupMembership: agent-a\n", has("agent-a")],
          [`GroupMembership: ${ME} ${ME} agent-a\n`, has(`${ME} ${ME} agent-a`)],
          [`GroupMembership: ${ME} agent-a \u001b[2Jb\n`, has(`${ME} agent-a [2Jb`)],
          ["No such key: GroupMembership\n", has("nobody")],
          ["", silent("no answer")],
        ] as const) {
          refused(said, group(members));
        }
        for (const [answer, said] of [
          [`GroupMembership: ${ME} agent-a\\nno data source`, silent("no data source")],
          [
            "DS Error: -14136 (eDSRecordNotFound)",
            "there is no group jarvis-voice: do the three lines with dseditgroup in step 1 of the RUNBOOK first.",
          ],
        ] as const) {
          inFront("dscl", `printf '${answer}\\n' >&2; exit 56`, () => refused(said, () => {}));
        }
        group(`GroupMembership: agent-b ${ME}\n`)();
        expect(install().code).toBe(0);
        expect(text(record)).toBe("agent-b\n");
        // A record with a name stays.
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
          `${path} is not root's, is a link, has an access list or can be written by others: send this line to the person who made the folder.`;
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
        stopped(`macOS shows no folder ${at}/none: type the command again with the right path.`, [
          ...["install", `${at}/none`, sum],
        ]);
        const use = "use install <folder> <sha256>, start, or back.";
        for (const words of [[], ["install", at], ["start", "now"], ["check"], ["back", ""]]) {
          stopped(use, words);
        }
        write("uid", "501\n");
        for (const words of [whole, ["start"], ["back"]]) stopped("run this with sudo.", words);
        write("uid", "0\n");
        // `id` names no account, or it gives a number and fails.
        const restart = "restart this Mac, and type the same command again.";
        const unsure = `macOS does not say whether there is an account ${ME} (${GUI.slice(4)}): ${restart}`;
        for (const [lines, said] of [
          [
            "[ $# = 1 ] || { id -u no-such-user; exit 1; }",
            `there is no account ${ME}: do steps 1 and 2 of the RUNBOOK first.`,
          ],
          ['[ $# = 1 ] || { id "$@"; exit 1; }', unsure],
          ['[ $# = 2 ] || { id "$@"; exit 1; }', `macOS does not say who runs this: ${restart}`],
        ] as const) {
          const none = `echo "<dscl_cmd> DS Error: -14136 (eDSRecordNotFound)" >&2; exit 56`;
          inFront("dscl", none, () => inFront("id", lines, () => stopped(said, whole)));
        }
        // The real `id` says of an account that is there "no such user" when it cannot reach the directory.
        const away = `exec sandbox-exec -p '(version 1)(allow default)(deny mach-lookup (global-name-regex #"^com\\.apple\\.system\\.opendirectoryd"))'`;
        inFront("dscl", `${away} /usr/bin/dscl "$@"`, () =>
          inFront("id", `[ $# = 1 ] || ${away} /usr/bin/id "$@"`, () =>
            stopped(
              `macOS does not say whether there is an account ${ME} (Operation failed with error: eServerError): ${restart}`,
              whole,
            ),
          ),
        );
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

    it(
      "a second install, start or back during one of the three stops, and the first ends as if it had been alone",
      () => {
        const others = ["start", "back", `install ${join(at, "folder")} ${sum}`];
        const busy =
          "Stopped: another install, start or back is still at work on this Mac: wait until it has ended, and type the same command again.\n";
        // While the folder is copied, between the parts that go in place, after `start` has loaded the jobs, and
        // between the parts that `back` takes out. Without the lock the other runs come here too, so each place has
        // its turn once.
        const places: [string, () => ReturnType<typeof script>, string, string, string[]][] = [
          ["v1", () => install(), "cp", "*", fresh],
          ["v1", () => install(), "mv", "*/new/copy/stt*", fresh],
          ["new", () => script("start"), "sleep", "*", running],
          ["running", () => script("back"), "mv", "*/stt*", v1],
        ];
        for (const [index, [from, outer, name, when, then]] of places.entries()) {
          keep(at, from, "restore");
          login();
          const said = join(at, `during-${index}`);
          const runs = others.map((words) => `/bin/sh ${at}/voice-host.sh ${words} || :`);
          const lines = `case $* in ${when}) [ -e ${said} ] || { : >${said}; { ${runs.join("; ")}; } >>${said} 2>&1; } ;; esac`;
          const { code, err } = inFront(name, lines, outer);
          expect([index, text(said)]).toEqual([index, busy.repeat(others.length)]);
          expect([index, code, err]).toEqual([index, 0, ""]);
          const jobs = (lines: string[]) =>
            lines.filter((line) => !line.startsWith(`launchd/${GUI} `));
          expect([index, jobs(machine(at))]).toEqual([index, jobs(then)]); // but for the login itself
        }
        keep(at, "v1", "restore");
        const { code, err } = inFront("lockf", "exit 71", () => install());
        expect([code, err]).toEqual([
          1,
          "Stopped: macOS does not say whether another install, start or back is at work (71): restart this Mac, and type the same command again.\n",
        ]);
        expect(machine(at)).toEqual(v1);
      },
      LIMIT,
    );

    it(
      "when macOS does not say whether a part, a marker or their folder is there, the script stops, and back makes the Mac as V1 left it",
      () => {
        const whole = ["install", join(at, "folder"), sum];
        for (const [from, words, count] of [
          ["v1", whole, 10],
          ["new", whole, 7],
          ["new", ["back"], 11],
          ["new", ["start"], 3],
        ] as const) {
          /** Runs the script, and its look number `n` fails. Gives what it says, and the paths it looked at. */
          const look = (n: number) => {
            keep(at, from, "restore");
            write("looks", "");
            const no = `{ echo "stat: $1: stat: Input/output error" >&2; exit 1; }`;
            const lines = `echo "$1" >>${at}/looks\n[ $(wc -l <${at}/looks) != ${n} ] || ${no}`;
            const { code, err } = inFront("stat", lines, () => script(...words));
            return { code, err, paths: text(join(at, "looks")).trim().split("\n") };
          };
          const all = look(0).paths;
          const parts = [...all.entries()].filter(
            ([, path]) => path.includes("/libexec/bob") || path.endsWith(".plist"),
          );
          expect([from, words, parts.length]).toEqual([from, words, count]);
          for (const [n, path] of parts) {
            const said = `Stopped: macOS does not say whether ${path} is there (stat: ${path}: stat: Input/output error): restart this Mac`;
            expect([words, n, look(n + 1)]).toMatchObject([
              ...[words, n],
              { code: 1, err: expect.stringContaining(said) },
            ]);
            script("back");
            expect([words, n, machine(at)]).toEqual([words, n, v1]);
          }
        }
      },
      LIMIT,
    );

    const ROOTS = "me=$(id -u) || me=";
    /** The commands with which the script changes something outside `new`, as bash names them. Some of these work
     *  in `new` or change nothing. */
    const CHANGES = "mv*|mkdir*|rm*|cp*|chown*|chmod*|launchctl\\ boot*|:*";
    /** Kills the script before number `n` of these commands. With 0 it says at its end how many there were. */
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
      "Stopped: there is no new version in place, or the last install or back is not finished: type the install command first.\n";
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
      "an install over V1, cut before each of these commands: start refuses, and the same install again ends as a whole one",
      () => {
        // Without the record of bob's account, so that its change is one of them.
        keep(at, "v1", "restore");
        rmSync(join(at, state, "agent-user"));
        keep(at, "no-record");
        eachCut("no-record", ["install", join(at, "folder"), sum], 28, (n, last) => {
          // The last one takes `new` away, and the install is through before it.
          expect([n, script("start").err]).toEqual([n, last ? noLogin : notWhole]);
          const { code, err } = install();
          expect([n, code, err]).toEqual([n, 0, ""]);
          expect([n, machine(at)]).toEqual([n, fresh]);
        });
      },
      LIMIT,
    );

    it(
      "an install over V1, cut before each of these commands: back makes the Mac as V1 left it, with V1's job loaded",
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
    /** The run of `start` before this waited once, after its last check and before it asks for the job. */
    const waited = () => {
      const all = calls(at);
      expect(all.filter((call) => call.startsWith("sleep "))).toEqual(["sleep 5"]);
      expect(all.slice(-2)).toEqual(["sleep 5", `launchctl print ${GUI}/${VOICE}`]);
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
        // The stand-in refuses the usual path, as macOS does, so `start` has to name the other one.
        for (const label of [VOICE, STT]) {
          const usual = join(at, `mac/usr/local/libexec/bob/reachy-voice/${label}.plist`);
          expect(existsSync(usual)).toBe(true);
          const refused = run([join(at, "bin/launchctl"), "bootstrap", GUI, usual], {});
          expect(refused).toMatchObject({
            code: 5,
            err: expect.stringContaining("Bootstrap failed: 5"),
          });
        }
        expect(loaded()).toEqual([""]);
        expect(start()).toEqual([0, green, "", [`${VOICE}.plist`, `${STT}.plist`]]);
        waited();
        expect(loaded()).toEqual([`${GUI}/${STT}`, `${GUI}/${VOICE}`]);
        expect(machine(at)).toEqual(running);
        expect(start()).toEqual([0, green, "", []]);
        waited();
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
        const log = `Stopped: macOS says that it did not load ${VOICE} (see the line above): log ${ME} out and in again`;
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
          write("calls", "");
          const { code, err } = script("start");
          write("state", "running");
          // The log is read as the sidecar's account.
          expect(calls(at).filter((call) => call.startsWith("sudo "))).toEqual([
            `sudo -u ${ME} sh -c [ ! -f "$1" ] || tail -c 400 "$1" sh ${logFile}`,
          ]);
          const said = `Stopped: five seconds later the sidecar does not run, and the end of its log, as far as it can be read and printed, is "${last}": send`;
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
      "start says so when macOS does not answer whether the account has logged in, or whether the sidecar runs",
      () => {
        keep(at, "new", "restore");
        const silent = (domain: string) => `[ "$*" != "print ${domain}" ] || exit 5`;
        const login = `Stopped: macOS does not say whether ${GUI} is loaded (5): restart this Mac`;
        const first = inFront("launchctl", silent(GUI), () => script("start"));
        expect(first).toMatchObject({ code: 1, err: expect.stringContaining(login) });
        keep(at, "running", "restore");
        const runs =
          "Stopped: macOS does not say whether the sidecar runs (see the line above): type";
        const then = inFront("launchctl", silent(`${GUI}/${VOICE}`), () => script("start"));
        expect(then).toMatchObject({ code: 1, err: expect.stringContaining(runs) });
      },
      LIMIT,
    );

    it(
      "install, start and back only read from the directory of the accounts and groups",
      () => {
        rmSync(join(at, state, "agent-user"));
        login();
        const members = "dscl . -read /Groups/jarvis-voice GroupMembership";
        const accounts = "dscl . -list /Users UniqueID"; // by launch.py --check
        for (const [words = [], asked] of [
          [
            ["install", join(at, "folder"), sum],
            [members, accounts],
          ],
          [["start"], [accounts, accounts]],
          [["back"], []],
        ]) {
          write("calls", "");
          expect(script(...words)).toMatchObject({ code: 0, err: "" });
          expect(calls(at).filter((call) => call.startsWith("dscl "))).toEqual(asked);
        }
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
      "install stops when one or both of the two jobs are loaded at its end; start then asks for install, and back works",
      () => {
        login();
        const before = machine(at);
        const listening = `listen ${join(at, state, "run/stt.sock")} ${0o600}`;
        const missing = (label: string) =>
          `${refusedCheck} (launch.py --check: LAUNCH_NOT_LOADED: ${label} loaded in no domain`;
        for (const [label, lines, said] of [
          [VOICE, "", missing(STT)],
          [STT, listening, missing(VOICE)],
          [
            "*",
            listening,
            "the new version is in place, but its two jobs are loaded, and they should not be yet: type",
          ],
        ] as const) {
          keep(at, "v1", "restore");
          login();
          // Somebody loads the job after the script ended both, and before it puts the new files in place.
          const load = `cp ${at}/running/launchd/${GUI}/${label} ${at}/launchd/${GUI}/; ${lines}`;
          const { code, err } = inFront("mkdir", `case $* in */new/old) ${load} ;; esac`, () =>
            install(),
          );
          expect([label, code, err]).toEqual([
            label,
            1,
            expect.stringContaining(`Stopped: ${said}`),
          ]);
          expect([label, script("start").err]).toEqual([label, notWhole]);
          expect([label, script("back")]).toMatchObject([label, { code: 0, err: "" }]);
          expect([label, machine(at)]).toEqual([label, before]);
        }
      },
      LIMIT,
    );

    it(
      "back takes the running version out, also when it was cut before one of these commands, and install puts it in again",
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
          // Until `mixed` is there, which is before the first part moves, start loads the new version's jobs again.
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
          // A socket that is left from the jobs that ran is not compared.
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
      "an install over another new version, cut before each of these commands: start takes a whole version only, and install and back end as whole ones",
      () => {
        // The other version has another file in each part.
        appendFileSync(join(made.from, "sidecar.py"), "# another version\n");
        edit(join(made.from, "voice-launcher.c"), '"VOICE_LAUNCHER_ROOT_REFUSED"', '"OTHER"');
        edit(join(made.from, "build-stt.sh"), "return 0", "return 2");
        writeFileSync(join(at, "other.onnx"), "another voice");
        writeFileSync(join(at, "other.onnx.json"), "{}");
        write("uid", "501\n");
        const prepared = made.prepare("other", "other.onnx");
        write("uid", "0\n");
        expect(prepared.code, prepared.text).toBe(0);
        const folder = join(at, "other");
        const words = ["install", folder, sha256(readFileSync(join(folder, "SHA256SUMS")))];
        const parts = [
          "reachy-voice/sidecar.py",
          "voice-launcher",
          "stt/reachy-stt",
          "piper/voice.onnx",
        ];
        for (const path of parts) {
          const same = readFileSync(join(folder, path)).equals(readFileSync(inFolder(path)));
          expect([path, same]).toEqual([path, false]);
        }

        keep(at, "v1", "restore");
        login();
        const before = machine(at);
        expect(script(...words)).toMatchObject({ code: 0, err: "" });
        const other = machine(at);
        expect(script("start")).toMatchObject({ code: 0, out: green, err: "" });
        const otherRuns = machine(at);
        expect(otherRuns).not.toEqual(running);

        const started = new Set<string>();
        eachCut("running", words, 24, (n, last) => {
          keep(at, "cut");
          const { code, err } = script("start");
          if (code === 0) {
            expect([n, machine(at)]).toEqual([n, last ? otherRuns : running]);
            started.add(last ? "the other" : "the one before");
          } else expect([n, err]).toEqual([n, notWhole]);
          keep(at, "cut", "restore");
          expect([n, script(...words)]).toMatchObject([n, { code: 0, err: "" }]);
          // A socket that is left from the jobs that ran is not compared.
          expect([n, machine(at).filter((line) => !line.includes("/stt.sock "))]).toEqual([
            n,
            other,
          ]);
          keep(at, "cut", "restore");
          expect([n, script("back")]).toMatchObject([n, { code: 0, err: "" }]);
          expect([n, machine(at)]).toEqual([n, before]);
        });
        expect([...started]).toEqual(["the one before", "the other"]);
      },
      2 * LIMIT,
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
      "back puts V1 in place also when the sidecar's account left a folder where the socket was",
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
        // launchctl fails, or it says yes and the job is not there.
        for (const status of ["5", "0"]) {
          keep(at, "new", "restore");
          write("broken", "bootstrap system");
          write("status", status);
          const said =
            "Stopped: the version from before is back, but its job is not confirmed as loaded: restart this Mac, and type the same command again.\n";
          expect([status, script("back")]).toMatchObject([status, { code: 1, err: said }]);
          rmSync(join(at, "broken"));
          expect([status, script("back")]).toMatchObject([status, { code: 0, err: "" }]);
          expect([status, machine(at)]).toEqual([status, v1]);
        }
      },
      LIMIT,
    );
  },
);
