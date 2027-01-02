// A Mac in a temporary folder for scripts/voice-host.sh (bob#356): a copy of the script with its paths moved
// below that folder (the script itself has no variable for that), an install of V1, and stand-ins for what needs
// root or another account: id, chown, sudo, dscl and launchctl. `sleep` does not wait. All but `id` note their
// calls in `calls`. The account that runs the tests is the sidecar's, and root. launch.py --check is the real
// one, moved alike.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { checkout, edit, executable, ROOT, run, sha256, swap } from "./voice-host-checkout.js";

export const ME = userInfo().username;
const UID = userInfo().uid;
export const VOICE = "dev.tps.reachy-voice";
export const STT = "dev.tps.reachy-stt";
export const GUI = `gui/${UID}`;
export const SPEAKERPHONE = {
  name: "Speakerphone",
  uid: "Maker:Speaker é:1,2",
  usable: true,
  transport: "usb",
};
const text = (path: string) => readFileSync(path, "utf8");

/** The script or launch.py with the Mac's folders below `mac`. `/usr`, `/Library` and `/` stay. */
const moved = (source: string, mac: string) =>
  source
    .replaceAll("/usr/local", `${mac}/usr/local`)
    .replaceAll(/\/Library\/(?=LaunchDaemons|LaunchAgents)/g, `${mac}/Library/`);

// launchd: a job that is loaded is a file `launchd/<domain>/<label>` with what `launchctl print` says of it, and
// an account that is logged in a folder `launchd/gui/<uid>`. A call that has the text in the file `broken` does
// nothing and ends with the status in `status`. As on macOS 27, it loads no file whose path begins with
// /usr/local/lib, and says the usual path of one that it loaded by its name below /System/Volumes/Data.
const LAUNCHCTL = `#!/bin/sh
echo "launchctl $*" >>AT/calls
if [ -e AT/broken ]; then case "$*" in *"$(cat AT/broken)"*) exit "$(cat AT/status)" ;; esac; fi
case $1 in
  print)
    if [ -f "AT/launchd/$2" ]; then exec cat "AT/launchd/$2"; fi
    if [ -d "AT/launchd/$2" ]; then exit 0; fi
    case $2 in gui/*) [ -d AT/launchd/${GUI} ] || exit 125 ;; esac
    exit 113 ;;
  bootout) [ -f "AT/launchd/$2" ] || exit 3; rm "AT/launchd/$2" ;;
  bootstrap)
    [ -d "AT/launchd/$2" ] || exit 125
    case $3 in AT/mac/usr/local/lib*) echo "Bootstrap failed: 5: Input/output error" >&2; exit 5 ;; esac
    exec /usr/bin/python3 -I -c '
import os, plistlib, sys
folder, path = sys.argv[1:]
with open(path, "rb") as source:
    job = plistlib.load(source)
args = job["ProgramArguments"]
with open(folder + "/" + job["Label"], "x") as out:
    out.write("x = {\\n\\tpath = %s\\n\\tstate = %s\\n\\n\\tprogram = %s\\n\\targuments = {\\n" % (
        path.removeprefix("/System/Volumes/Data"), open("AT/state").read(), args[0]))
    out.writelines("\\t\\t" + arg + "\\n" for arg in args)
    out.write("\\t}\\n}\\n")
if "Sockets" in job:
    listener = job["Sockets"]["Listeners"]
    os.execv("AT/bin/listen", ["listen", listener["SockPathName"], str(listener["SockPathMode"])])
' "AT/launchd/$2" "$3" ;;
esac
`;

// Makes the socket <path> with the mode <decimal>. The whole path can be too long for a socket.
const LISTEN = `#!/usr/bin/python3 -I
import os, socket, sys
os.chdir(os.path.dirname(sys.argv[1]))
name = os.path.basename(sys.argv[1])
if os.path.exists(name): os.unlink(name)
socket.socket(socket.AF_UNIX).bind(name)
os.chmod(name, int(sys.argv[2]))
`;

/** Everything in `at`; the folder for `install` is made once by the real voice-host-prepare.sh. A program
 *  that the script calls by its name alone is taken from `at`/front first, where a test can put one. */
export function mac(at: string) {
  const made = checkout(at);
  const root = join(at, "mac");
  const launch = join(made.from, "launch.py");
  writeFileSync(launch, moved(text(launch), root));
  edit(launch, 'SIDECAR_USER = "jarvis-sidecar"', `SIDECAR_USER = "${ME}"`);
  edit(launch, "INSTALL_OWNER = 0", `INSTALL_OWNER = ${UID}`);
  edit(launch, "os.geteuid() != 0", "False");
  for (const tool of ["/bin/launchctl", "/usr/bin/dscl"]) {
    edit(launch, `"${tool}"`, `"${at}/bin/${tool.split("/").at(-1)}"`);
  }
  writeFileSync(
    join(made.from, "microphone.py"),
    `import sys\nassert sys.argv[1:] == ["--list"]\nsys.stdout.write(open("${at}/microphones").read())\n`,
  );
  mkdirSync(join(at, "front"));
  const folder = made.prepare("folder");
  if (folder.code !== 0) throw new Error(folder.text);

  const tools: Record<string, string> = {
    id: `[ $# = 1 ] || exec /usr/bin/id "$@"\ncat ${at}/uid`,
    chown: "",
    // A program that waits for ever, as on a pipe, is ended after ten seconds, and its output says so.
    sudo: `[ "$1" = -u ] || exit 64\nshift 2\nexec /usr/bin/perl -e '
my $child = fork;
exec @ARGV if !$child;
$SIG{ALRM} = sub { kill 9, $child; print "ENDED AFTER 10 S"; exit 1 };
alarm 10;
waitpid $child, 0;
exit $? >> 8;
' "$@"`,
    sleep: "",
    dscl: `case "$*" in *-list*) echo "${ME} ${UID}"; echo "root 0" ;; *) cat ${at}/group ;; esac`,
  };
  for (const [name, body] of Object.entries(tools)) {
    const note = name === "id" ? "" : `echo "${name} $*" >>${at}/calls\n`;
    executable(join(at, "bin", name), `#!/bin/sh\n${note}${body}\n`);
  }
  executable(join(at, "bin/listen"), LISTEN);
  executable(join(at, "bin/launchctl"), LAUNCHCTL.replaceAll("AT/", `${at}/`));
  /** Puts the script there, after `change`. */
  const script = (change = (source: string) => source) => {
    let source = moved(change(text(join(ROOT, "scripts/voice-host.sh"))), root);
    source = swap(source, "export PATH=/usr", `export PATH=${at}/front:${at}/bin:/usr`);
    source = swap(source, "exec 9</var/root\n", `exec 9<${at}/front\n`);
    source = swap(source, "WHO=jarvis-sidecar\n", `WHO=${ME}\n`);
    source = swap(source, "! -user root", `! \\( -user root -o -user ${ME} \\)`);
    writeFileSync(join(at, "voice-host.sh"), source);
  };
  script();
  return { ...made, root, script, sum: () => sha256(readFileSync(join(at, "folder/SHA256SUMS"))) };
}

const BOB = "usr/local/libexec/bob";
/** The Mac as V1 left it: two folders, its daemon, loaded, and the sidecar's own folders. */
export function withV1(at: string): void {
  const root = join(at, "mac");
  for (const dir of ["reachy-voice", "piper/lib"])
    mkdirSync(join(root, BOB, dir), { recursive: true });
  for (const [dir, mode] of Object.entries({ work: 0o700, run: 0o750, log: 0o700 })) {
    mkdirSync(join(root, "usr/local/var/bob/reachy-voice", dir), { recursive: true });
    chmodSync(join(root, "usr/local/var/bob/reachy-voice", dir), mode);
  }
  for (const dir of ["LaunchDaemons", "LaunchAgents"])
    mkdirSync(join(root, "Library", dir), { recursive: true });
  for (const file of [
    "reachy-voice/sidecar.py",
    "reachy-voice/launch.py",
    "piper/piper",
    "piper/lib/old.py",
  ]) {
    writeFileSync(join(root, BOB, file), `V1 ${file}\n`);
  }
  writeFileSync(join(root, "usr/local/var/bob/reachy-voice/agent-user"), "agent-a\n");
  const plist = join(root, "Library/LaunchDaemons", `${VOICE}.plist`);
  writeFileSync(
    plist,
    `<plist><dict><key>Label</key><string>${VOICE}</string>
<key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>\n`,
  );
  mkdirSync(join(at, "launchd/system"), { recursive: true });
  mkdirSync(join(at, "launchd/gui"));
  for (const [name, content] of Object.entries({
    uid: "0\n",
    calls: "",
    state: "running",
    group: `GroupMembership: ${ME} agent-a\n`,
    microphones: `${JSON.stringify(SPEAKERPHONE)}\n`,
  })) {
    writeFileSync(join(at, name), content);
  }
  run([join(at, "bin/launchctl"), "bootstrap", "system", plist], {});
  chmodSync(join(root, "usr/local"), 0o755);
}

/** Each file and folder of the Mac with its mode, each file's sha1, and the same for the loaded jobs. */
export function machine(at: string): string[] {
  const all = `cd ${at} && find mac launchd -exec stat -f '%N %Sp' {} + && find mac launchd -type f -exec shasum {} +`;
  return run(["/bin/sh", "-c", all], {}).out.trim().split("\n").sort();
}
/** Keeps the Mac as it is now under a name, or puts it back. */
export function keep(at: string, name: string, direction: "save" | "restore" = "save"): void {
  const kept = join(at, name);
  const [from, to] = direction === "save" ? [at, kept] : [kept, at];
  const parts = "mac launchd";
  const copy = `mkdir -p ${to} && cd ${to} && rm -rf ${parts} && cd ${from} && cp -Rpc ${parts} ${to}/`;
  const { code, text: said } = run(["/bin/sh", "-c", copy], {});
  if (code !== 0) throw new Error(said);
  // cp does not copy a socket.
  const socket = join(at, "mac/usr/local/var/bob/reachy-voice/run/stt.sock");
  if (existsSync(join(at, "launchd", GUI, STT)))
    run([join(at, "bin/listen"), socket, `${0o600}`], {});
}
export const calls = (at: string) => text(join(at, "calls")).trim().split("\n");
export const installed = (at: string, path: string) => join(at, "mac", BOB, path);
