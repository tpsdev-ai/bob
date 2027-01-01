// bob#613: scripts/private-talk-account.sh on a Mac that is thrown away afterwards (GitHub's). It
// makes the account; `bob talk --ssh` logs in with the real ssh, signs in and asks; and `remove`
// takes everything away. Stand-ins: Google, the browser and the model program. It needs root and
// changes the machine, so it runs with BOB_ACCOUNT_PROOFS=1 only.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { terminal } from "./terminal-613.js";

const DIR = "/Library/bob-talk";
const LIVE = "/Users/_bobtalk";
const RULE = "/private/etc/ssh/sshd_config.d/000-bob-talk.conf";
const SSHD = "/etc/ssh/sshd_config";
const GRANT = `${LIVE}/.bob/host/google/agent-a`;
/** Where the stand-in for Google writes what it is asked to revoke. */
const REVOKED = "/private/tmp/bob-613-revoked";
const LIMIT = 1_200_000;
const repo = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const SCRIPT = repo("scripts/private-talk-account.sh");
/** Made by `beforeAll`: where this file is skipped, it leaves nothing. */
let root = "";
let env: Record<string, string> = {};

const run = (command: string[], typed = "") => {
  const stdin = Buffer.from(typed);
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, { stdin, env, timeout: 300_000 });
  return { code: exitCode, text: `${stdout}${stderr}` };
};
/** As root, from an administrator's login with ssh, which has no rights beyond those on anybody's
 *  Mac. The command has no single quote in it. */
const asRoot = (command: string, typed = "") =>
  run(["ssh", "here", `sudo sh -c '${command}'`], typed);
/** The same as the account of the talk; the command has no double quote in it either. */
const asAccount = (command: string, typed = "") =>
  asRoot(`sudo -H -u _bobtalk sh -c "${command}"`, typed);
const script = (words: string, typed = "") =>
  asRoot(`LC_ALL=en_US.UTF-8 sh ${SCRIPT} ${words}`, typed);
/** The script in a shell that has run `first`; at its own end it says how many commands were counted. */
const after = (first: string, words: string) =>
  asRoot(`exec 9>&1; ${first}; set -- ${words}; . ${SCRIPT}; echo COMMANDS \${n:-0} >&9`, "y\n");
/** A `find` that fails in one place and works in the others. */
const blindFor = (place: string) =>
  `find() { [ "$1" != ${place} ] || return 70; command find "$@"; }`;
/** A command that says all it has to say, or its first `lines`, and then fails, for the words `when`. */
const half = (command: string, when: string, lines = 999) =>
  `${command}() { case "$*" in ${when}) command ${command} "$@" | sed -n 1,${lines}p; return 70;; esac; command ${command} "$@"; }`;
/** The account's folder for temporary files is not named. */
const mute = `sudo() { case "$*" in *getconf*) return 70;; esac; command sudo "$@"; }`;
const twoWithOne = "another account has the number of _bobtalk, too";
/** The list of numbers has another account with this one, before or after all others. `dscl` of macOS 26
 *  and 27 gives no second account the same number (it ends with 55), so the tests only name one. */
const twin = (number: string, place: "first" | "last") => {
  const lines = [`echo "_twin ${number}"`, 'command dscl "$@"'];
  const list = (place === "first" ? lines : lines.reverse()).join("; ");
  return `dscl() { case "$*" in ". -list /Users UniqueID") ${list};; *) command dscl "$@";; esac; }`;
};
const KILL = "{ echo CUT >&9; kill -9 \\$\\$; }";
/** Says `CUT` and kills the script before its command number `n`. */
const cutAt = (n: number, words: string) =>
  after(`set -T; n=0; trap "n=\\$((n+1)); [ \\$n -ne ${n} ] || ${KILL}" DEBUG`, words);
/** Says `CUT` and kills the script before the command that looks so, the first or a later time. */
const cutBefore = (command: string, words: string, time = 1) =>
  after(
    `set -T; n=0; trap "case \\$BASH_COMMAND in ${command}) n=\\$((n+1)); [ \\$n -ne ${time} ] || ${KILL};; esac" DEBUG`,
    words,
  );
/** That a run was killed, and did not come to an end of its own before that. */
const isCut = (what: unknown, { code, text }: { code: number; text: string }) => {
  expect([what, code === 0, text]).toEqual([what, false, expect.stringContaining("CUT")]);
  expect(text).not.toMatch(/^(COMMANDS|Ready|Removed|Stopped)/m);
  // It can leave the folder in which $DIR gets and loses its name. Only the record is in there.
  const left = asRoot("find /private/var/tmp/bob-talk.* -type f 2>/dev/null").text;
  for (const file of left.split("\n").filter(Boolean)) expect(file).toEndWith("/made");
  asRoot("rm -rf /private/var/tmp/bob-talk.*");
};
/** Names, owners (as numbers) and modes beside the script's things, sshd's files, the accounts with their
 *  numbers, the list for Remote Login and what sshd does with the administrator. The content of the
 *  script's own rule is in it, but not what is in the files under DIR and LIVE. macOS keeps an empty line
 *  for the members of the list after the last one has gone. */
const machine = () => {
  const { text } = asRoot(
    `find /Library /Users /private/etc/ssh ${dirname(RULE)} -maxdepth 1 -print0 | sort -z |
      xargs -0 stat -f "%N %u %Sg %Sp"; cat ${SSHD} ${dirname(RULE)}/*; dscl . -list /Users UniqueID;
      ls -d /private/var/tmp/bob-talk.* 2>/dev/null;
      dscl . -read /Groups/com.apple.access_ssh GroupMembership GroupMembers NestedGroups 2>/dev/null |
        grep -v "^Group[A-Za-z]*: *$"; /usr/sbin/sshd -T -C user=$SUDO_USER,host=h,addr=127.0.0.1`,
  );
  return text;
};
/** The same without the folder of the script, where a `setup` that stops may leave its copies. */
const outside = () =>
  machine()
    .split("\n")
    .filter((line) => !line.startsWith(`${DIR} `))
    .join("\n");
/** What sshd does with a login of the administrator. */
const administrator = () =>
  asRoot("/usr/sbin/sshd -T -C user=$SUDO_USER,host=h,addr=127.0.0.1").text;

const executable = (path: string, text: string) => {
  writeFileSync(path, `#!/bin/sh\n${text}\n`);
  chmodSync(path, 0o755);
};
const host = (name: string, user: string, key: string) =>
  `Host ${name}\n  HostName 127.0.0.1\n  User ${user}\n  IdentityFile ${key}\n`;
/** The other computer: its keys, its ssh and a browser that says yes. */
function laptop(): void {
  root = mkdtempSync(join(tmpdir(), "bob-account-"));
  const bin = join(root, "bin");
  env = {
    ...{ HOME: join(root, "laptop"), PATH: `${bin}:${process.env.PATH}`, TERM: "xterm" },
    NODE_NO_WARNINGS: "1",
  };
  for (const name of ["bin", "laptop", "keys"]) mkdirSync(join(root, name));
  for (const name of ["person", "planted", "second"]) {
    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(root, "keys", name)]);
  }
  executable(join(bin, "ssh"), `exec /usr/bin/ssh -F ${root}/ssh_config "$@"`);
  executable(
    join(bin, "open"),
    `exec node -e 'const q = new URL(process.argv[1]).searchParams; fetch(q.get("redirect_uri") + "/?code=code-1&state=" + q.get("state"))' "$1"`,
  );
  writeFileSync(
    join(root, "ssh_config"),
    `${host("here", process.env.USER ?? "", process.env.BOB_ACCOUNT_KEY ?? "")}
${host("talk", "_bobtalk", `${root}/keys/person`)}
${host("planted", "_bobtalk", `${root}/keys/planted`)}
${host("second", "_bobtalk", `${root}/keys/second`)}
Host *\n  IdentitiesOnly yes\n  IdentityAgent none\n  BatchMode yes
  StrictHostKeyChecking accept-new\n  UserKnownHostsFile ${root}/known\n`,
  );
}

/** A folder for `setup`; `bob` is the package. The words for the command. */
function folder(name: string, bob: string, node: string, program: string): string {
  const at = join(root, name);
  mkdirSync(at);
  copyFileSync(bob, join(at, "bob.tgz"));
  executable(join(at, "node"), node);
  executable(join(at, "llama-server"), program);
  writeFileSync(join(at, "model.gguf"), "GGUF");
  writeFileSync(
    join(at, "bob.yaml"),
    `agent:\n  role: coder\nprovider:\n  name: ollama\n  model: other\ntools:\n  allow:\n    - read
private_answers:\n  model: local-a\n  context_window: 16384\n  time_zone: America/Chicago
  calendars:\n    personal: owner-a@example.com
  server:\n    program: ${DIR}/llama-server\n    model_file: ${DIR}/model.gguf\n`,
  );
  const daily = { requests: 200, items: 1000, decodedBytes: 8_388_608 };
  const grant = {
    ...{ agent: "agent-a", account: "agent-a@example.com", labels: [], lanModelPins: [] },
    operations: ["events.list", "events.get"],
    calendars: [{ id: "owner-a@example.com", role: "share" }],
    ...{ fields: ["summary", "start", "end"], limits: { task: {}, daily } },
  };
  writeFileSync(join(at, "grant.json"), JSON.stringify(grant));
  const installed = { client_id: "client-a.apps.example.com", client_secret: "client-secret-a" };
  writeFileSync(join(at, "oauth-client.json"), JSON.stringify({ installed }));
  copyFileSync(join(root, "keys/person.pub"), join(at, "key.pub"));
  return seal(name);
}
/** Writes the sums of the folder as it is now. The words for the command. */
function seal(name: string): string {
  const at = join(root, name);
  const sum = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const programs = ["node", "bob.tgz", "llama-server", "model.gguf"];
  const sums = [...programs, "bob.yaml", "grant.json", "oauth-client.json"]
    .map((part) => `${sum(readFileSync(join(at, part)))}  ${part}\n`)
    .join("");
  writeFileSync(join(at, "SHA256SUMS"), sums);
  return `setup agent-a ${at} ${sum(sums)}`;
}
/** Changes a file of the folder, seals it, and puts both back after `then`. */
function changed(name: string, change: Record<string, string>, then: (words: string) => void) {
  const files = [...Object.keys(change), "SHA256SUMS"].map((part) => join(root, name, part));
  const old = files.map((file) => readFileSync(file));
  for (const [part, text] of Object.entries(change)) writeFileSync(join(root, name, part), text);
  then(seal(name));
  for (const [i, file] of files.entries()) writeFileSync(file, old[i]);
}

describe.skipIf(process.env.BOB_ACCOUNT_PROOFS !== "1")("private-talk-account.sh (bob#613)", () => {
  // The stand-in for node finds the real one beside bob: in $DIR, or where `setup` has just put it.
  // Neither of the two runs as root.
  const whole = () =>
    folder(
      "whole",
      process.env.BOB_ACCOUNT_PACKAGE ?? "",
      `[ "$(id -u)" != 0 ] || exit 1; d=\${0%/*}/bob; [ -e $d/real-node ] || d=\${0%/*}/new/bob; exec $d/real-node --import $d/false-google.mjs "$@"`,
      `[ "$1" = --version ] || exec ${DIR}/node ${DIR}/bob/model-program.mjs ${LIVE} answers "$@"`,
    );
  /** A package that is quick to unpack, and whose bob cannot revoke. */
  const quick = () => {
    mkdirSync(join(root, "tar/package/bin"), { recursive: true });
    writeFileSync(join(root, "tar/package/bin/bob"), "");
    run(["tar", "-czf", join(root, "small.tgz"), "-C", join(root, "tar"), "package"]);
    return folder(
      "small",
      join(root, "small.tgz"),
      '[ "$(id -u)" != 0 ] && [ "$2" != google ]',
      "exit 0",
    );
  };
  const cleanups: Array<() => unknown> = [];
  beforeAll(laptop);
  afterAll(async () => {
    for (const cleanup of cleanups) await cleanup();
    asRoot(`rm -rf ${root}/good`);
    rmSync(root, { recursive: true, force: true });
  });
  const openTalk = async () => {
    const command = ["node", repo("bin/bob"), "talk", "--ssh", "talk"];
    // A sign-in needs three connections, and GitHub's Mac can be slow.
    const open = terminal(cleanups, command, env, root, 120_000);
    await open.shows("ends the talk.");
    return open;
  };
  const talk = async (question: string) => {
    const open = await openTalk();
    open.type(`${question}\r`);
    await open.shows(`own: ${question}`);
    open.type("exit\r");
    expect(await open.ends()).toBe(0);
    return open.screen();
  };
  const done = (words: string) => {
    const { code, text } = script(words, "y\n");
    expect([words, code, text]).toEqual([words, 0, expect.not.stringContaining("WRONG")]);
    return text;
  };
  const policy = () => asRoot(`cat ${GRANT}/policy.json`).text;
  /** The tokens that Google was asked to revoke since the last look. */
  const revoked = () => {
    const { code, text } = asRoot(`cat ${REVOKED} && rm ${REVOKED}`);
    const lines = code === 0 ? text.trim().split("\n") : [];
    return lines.map((line) => new URLSearchParams(line).get("token")).sort();
  };
  /** The account's folder for temporary files, which macOS makes at the first question for it. */
  const temporary = () => {
    const path = asRoot("sudo -H -u _bobtalk getconf DARWIN_USER_DIR").text.trim();
    expect(path).toEndWith("/0/");
    expect(asRoot(`ls -d ${path}`).code).toBe(0);
    return path.slice(0, -3);
  };
  const isGone = (path: string) => expect(asRoot(`ls -d ${path}`).code).not.toBe(0);
  let words = "";
  let before = "";
  let ready = "";
  let small = "";
  /** The policy file after the sign-in. */
  let signedIn = "";
  /** Whether this Mac has a list of the accounts for Remote Login. */
  let hasList = false;

  it(
    "refuses: a wrong name, half a path, and whatever is there already",
    () => {
      hasList = asRoot("dscl . -read /Groups/com.apple.access_ssh").code === 0;
      words = whole();
      small = quick();
      before = machine();
      const [, agent, at, sum] = words.split(" ");
      for (const [setup, said] of [
        [`setup ${"a".repeat(65)} ${at} ${sum}`, "64 characters"],
        [`setup --help ${at} ${sum}`, "no - in front"],
        [`setup Agent-a ${at} ${sum}`, "a-z, 0-9 and - only"],
        [`setup ${agent} whole ${sum}`, "the whole path"],
      ] as const) {
        const { code, text } = script(setup, "y\n");
        expect([setup, code, text]).toEqual([setup, 1, expect.stringContaining(said)]);
      }
      expect(machine()).toBe(before);
      // What `setup` writes into an account, and the id that macOS gives it.
      const keys =
        "GeneratedUID RealName UniqueID PrimaryGroupID NFSHomeDirectory UserShell Password IsHidden";
      const all = () =>
        machine() +
        asRoot(`dscl . -read /Users/_bobtalk ${keys} 2>&1 | sort; ls -lnR ${DIR} 2>&1`).text;
      const mine = `mkdir ${DIR}; echo "private-talk-account.sh made this folder and:" > ${DIR}/made`;
      const none = `dscl . -create /Users/_bobtalk RealName "Other (none)"`;
      const empty = `dscl . -create /Users/_bobtalk RealName "Other ()"`;
      for (const [make, unmake] of [
        [`mkdir ${DIR}`, `rmdir ${DIR}`],
        [`mkdir ${DIR}; echo home > ${DIR}/made`, `rm -r ${DIR}`],
        [
          `mkdir ${DIR}2; echo "private-talk-account.sh made this folder and:" > ${DIR}2/made; ln -s ${DIR}2 ${DIR}`,
          `rm -r ${DIR} ${DIR}2`,
        ],
        // The right words, but not from root: the folder or the record is the administrator's.
        [`${mine}; chown $SUDO_USER ${DIR}`, `rm -r ${DIR}`],
        [`${mine}; chown $SUDO_USER ${DIR}/made`, `rm -r ${DIR}`],
        ["dscl . -create /Users/_bobtalk", "dscl . -delete /Users/_bobtalk"],
        // Without a record, or with one that names no account, no account is the script's.
        [none, "dscl . -delete /Users/_bobtalk"],
        [empty, "dscl . -delete /Users/_bobtalk"],
        [`${mine}; ${none}`, `rm -r ${DIR}; dscl . -delete /Users/_bobtalk`],
        [`mkdir ${LIVE}`, `rmdir ${LIVE}`],
        // On a case-insensitive volume that is the same name.
        [`mkdir ${dirname(LIVE)}/_BobTalk`, `rmdir ${dirname(LIVE)}/_BobTalk`],
        [`echo "# of others" > ${RULE}`, `rm ${RULE}`],
      ] as const) {
        asRoot(make);
        const other = all();
        const { code, text } = script(words, "y\n");
        expect([make, code, text]).toEqual([
          ...[make, 1],
          expect.stringContaining("is there, but not from this script"),
        ]);
        for (const removal of [script("remove"), script("remove --without-revoke")]) {
          expect([make, removal.code, removal.text]).toEqual([
            ...[make, make.includes(DIR) ? 1 : 0],
            expect.stringMatching(/not from this script|nothing of this script/),
          ]);
        }
        expect(all()).toBe(other);
        asRoot(unmake);
      }
      const { code, text } = after(blindFor(dirname(DIR)), words);
      const said = `macOS does not say whether ${DIR} is there`;
      expect([code, text]).toEqual([1, expect.stringContaining(said)]);
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "makes: only from the files of the list, with this program and model in the settings, after `y`",
    () => {
      // Another account, whose name begins like the script's, has the number that it would take first.
      const other = "dscl . -create /Users/_bobtalk2";
      asRoot(`${other}; ${other} UniqueID 499`);
      before = machine();
      const administratorBefore = administrator();
      expect(administratorBefore).toMatch(/^AuthorizedKeysFile /im);
      const stops = (setup: string, said: string, typed = "y\n") => {
        const { code, text } = script(setup, typed);
        expect([said, code, text]).toEqual([said, 1, expect.stringContaining(said)]);
        expect(outside()).toBe(before);
        return text;
      };
      const no = stops(words, "The account, its home and the rule for sshd are as before.", "n\n");
      const [, sum] = run(["ssh-keygen", "-lf", join(root, "keys/person.pub")]).text.split(" ");
      expect(sum).toStartWith("SHA256:");
      expect(no).toContain(` ${sum} `);
      const yaml = join(root, "whole/bob.yaml");
      const good = readFileSync(yaml, "utf8");
      writeFileSync(yaml, `${good}# more`);
      stops(words, "bob.yaml is not the file that SHA256SUMS lists");
      writeFileSync(yaml, good);
      stops(words.replace(/\w+$/, "0".repeat(64)), "not the list you were given");
      // What only root can read does not come in through a link, although its sum is right.
      const grant = join(root, "whole/grant.json");
      const kept = join(root, "only-root/grant.json");
      mkdirSync(dirname(kept));
      renameSync(grant, kept);
      asRoot(`chown root ${kept}; chmod 600 ${kept}`);
      symlinkSync(kept, grant);
      stops(words, "grant.json cannot be read");
      // When the folder is root's, it does: the script reads as the owner of the folder.
      asRoot(`chown root ${join(root, "whole")}`);
      expect(stops(words, "as before", "n\n")).toContain(` ${sum} `);
      asRoot(`chown $SUDO_USER ${kept} ${join(root, "whole")}`);
      rmSync(grant);
      renameSync(kept, grant);
      const [top = "", server = ""] = good.split("  server:\n");
      for (const settings of [
        `${top}server:\n${server}`,
        top,
        good.replace("/model.gguf", "/model-gguf"),
        good.replace("/llama-server", "/llama-server2"),
        good.replace("context_window: 16384", "context_window: 1"),
      ]) {
        changed("whole", { "bob.yaml": settings }, (seal) => {
          stops(seal, "private_answers.server has to name");
        });
      }
      const cancelled = script("remove");
      expect(cancelled).toEqual({ code: 0, text: `Removed: ${DIR}.\n` });
      expect(machine()).toBe(before);

      // The same setting with a comment behind it.
      changed("whole", { "bob.yaml": good.replace("/model.gguf", "/model.gguf # ours") }, done);
      // The number that the script would take first gets free. The account keeps the one that it has.
      const number = asRoot("id -u _bobtalk").text.trim();
      asRoot(`${other} UniqueID 31999`);
      const yes = done(words);
      expect(asRoot("id -u _bobtalk").text.trim()).toBe(number);
      asRoot(`${other} UniqueID 499`);
      expect(yes).toContain("Ready: ssh _bobtalk@");
      expect(yes).toContain(`The key that may log in: 256 ${sum} `);
      const files = "agent agents bob bob.tgz keys llama-server login made model.gguf node";
      expect(asRoot(`ls ${DIR}`).text.trim().split("\n").join(" ")).toBe(files);
      ready = machine();
      expect(administrator()).toBe(administratorBefore);
      const numbers = asRoot("dscl . -list /Users UniqueID").text.match(/\d+$/gm) ?? [];
      expect(numbers.filter((one) => one === number)).toHaveLength(1);
      expect(Number(number)).toBeLessThan(500);
      const account = asRoot("dscl . -read /Users/_bobtalk IsHidden Password").text;
      expect(account).toMatch(/IsHidden: 1$/m);
      expect(account).toMatch(/^Password: \*$/m);
    },
    LIMIT,
  );

  it(
    "talks: sign-in, question, a second talk; the folder of the token is out of Time Machine",
    async () => {
      expect(await talk("at noon?")).toContain("Signed in as agent-a@example.com. Calendars: 1.");
      expect(asRoot(`tmutil isexcluded ${GRANT}`).text).toStartWith("[Excluded]");
      signedIn = policy();
      expect(signedIn).toContain("refresh-1");
      // The model may leave the folder after the first `setup`.
      renameSync(join(root, "whole/model.gguf"), join(root, "model.gguf"));
      expect(done(words)).not.toContain("Reading model");
      renameSync(join(root, "model.gguf"), join(root, "whole/model.gguf"));
      expect(machine()).toBe(ready);
      // Settings in the account's home count for nothing: the login names root's.
      asAccount(`mkdir -p ${LIVE}/agents/agent-a; echo > ${LIVE}/agents/agent-a/bob.yaml`);
      expect(await talk("and at noon?")).not.toContain("Signed in as");
      expect(policy()).toBe(signedIn);
      expect(asRoot(`grep -rl "at noon" ${LIVE}`).text).toBe("");
    },
    LIMIT,
  );

  it(
    "keeps apart: the account cannot change what it runs, and nothing in its home opens a login",
    () => {
      const programs = "node bob/bin bob/bin/bob llama-server model.gguf login keys made";
      const files = [DIR, ...`${programs} agents/agent-a agents/agent-a/bob.yaml`.split(" ")]
        .map((file) => (file === DIR ? file : `${DIR}/${file}`))
        .join(" ");
      const open = asAccount(
        `for f in ${files}; do test -e \\$f || echo no \\$f; test -w \\$f && echo open \\$f; done; true`,
      );
      expect(open.text).toBe("");
      expect(run(["ls", LIVE]).code).not.toBe(0);
      const key = readFileSync(join(root, "keys/planted.pub"), "utf8").trim();
      asAccount(`mkdir -p -m 700 ~/.ssh; echo ${key} > ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys;
        for f in .ssh/rc .profile .zshenv .bashrc; do echo touch ~/ran > ~/\\$f; done`);
      expect(run(["ssh", "planted", "id"]).text).toContain("Permission denied");
      // A key is the only thing that sshd offers: no password, no question.
      const keyless = run(["ssh", "-o", "PubkeyAuthentication=no", "talk", "id"]);
      expect(keyless.text).toContain("Permission denied (publickey).");
      expect(run(["ssh", "talk", "id"]).text).toContain(
        "the input from the other program ended, failed or exceeded",
      );
      expect(asRoot(`ls ${LIVE}/ran`).code).not.toBe(0);
      const forward = ["-o", "ExitOnForwardFailure=yes", "-N", "-R", "0:127.0.0.1:9", "talk"];
      expect(run(["ssh", ...forward]).text).toContain("forwarding failed");
    },
    LIMIT,
  );

  it(
    "checks: says what is wrong, and `setup` puts right what is its own",
    () => {
      const programs = "only root can change the programs";
      const home = "the account's home belongs to it, with mode 0700 and no ACL";
      const rule =
        "the rule's file is the first that sshd reads, and a login from this Mac gets its nine values";
      const settings = "bob reads this llama-server and this model in the settings";
      const oneKey = "the key file has one key";
      const starts = "the account can run the login file, and it is what this script writes";
      const yaml = `${DIR}/agents/agent-a/bob.yaml`;
      const entry = "the account is in macOS's list for Remote Login";
      const saysWrong = (change: string, wrong: string) => {
        expect([change, asRoot(change).code]).toEqual([change, 0]);
        const { code, text } = script("check");
        expect([change, code, text]).toEqual([
          change,
          1,
          expect.stringContaining(`WRONG  ${wrong}`),
        ]);
      };
      asRoot(`cp -Rp ${DIR} ${root}/good; cp ${RULE} ${root}/rule`);
      const back = (file: string) => asRoot(`cat ${root}/good/${file} > ${DIR}/${file}`);
      for (const [change, wrong] of [
        [`chmod g+w ${DIR}/bob`, programs],
        [`chmod +a "everyone allow write" ${DIR}/node`, programs],
        [`chown _bobtalk ${yaml}`, programs],
        [`ln -s /private/tmp/x ${DIR}/bob/x`, programs],
        [`rm ${DIR}/keys`, programs],
        [`rm ${DIR}/login`, programs],
        [`chmod 600 ${DIR}/model.gguf`, "the account can read the model"],
        [`mv ${DIR}/bob/bin/bob ${DIR}/bob/bin/bob2`, "bob starts for the account"],
        [`chmod 755 ${LIVE}`, home],
        [`chmod +a "everyone allow list,search" ${LIVE}`, home],
        ["dscl . -delete /Users/_bobtalk UniqueID", "no other account has its number"],
        ["dscl . -delete /Users/_bobtalk IsHidden", "the account is hidden"],
        ["dscl . -create /Users/_bobtalk Password x", "the account is hidden"],
        [`rm ${RULE}`, rule],
        ...(hasList
          ? [["dseditgroup -o edit -d _bobtalk -t user com.apple.access_ssh", entry] as const]
          : []),
      ]) {
        saysWrong(change, wrong);
        done(words);
      }
      // A home of somebody else `setup` does not take: that one goes back by hand.
      saysWrong(`chown root ${LIVE}`, home);
      asRoot(`chown _bobtalk ${LIVE}`);
      // The account can look into these folders: only the sandbox of `check` closes them.
      const closed = ["/opt", "/usr/local", "/Volumes"];
      expect(asAccount(`ls ${closed.join(" ")} >/dev/null`).code).toBe(0);
      for (const [change, wrong] of [
        ...closed.map(
          (one) =>
            [
              `printf "#!/bin/sh\\nls ${one}" > ${DIR}/node`,
              "node starts for the account",
            ] as const,
        ),
        // A program that needs a file from a folder where others can put one.
        [`printf "#!/bin/sh\\ncat /Users/.localized" > ${DIR}/node`, "node starts for the account"],
        [
          `printf "#!/bin/sh\\ncat /Users/.localized" > ${DIR}/llama-server`,
          "llama-server starts for the account",
        ],
        [`: > ${DIR}/keys`, oneKey],
        [`cat ${root}/keys/planted.pub >> ${DIR}/keys`, oneKey],
        [`sed -i "" "s/^restrict,pty //" ${DIR}/keys`, oneKey],
        [`sed -i "" "s/ AAAA/ AAAB/" ${DIR}/keys`, oneKey],
        [`chmod 644 ${DIR}/login`, starts],
        [`echo id >> ${DIR}/login`, starts],
        [`echo >> ${DIR}/login`, starts],
        [`text=$(cat ${DIR}/login); printf %s "$text" > ${DIR}/login`, starts],
        [`printf "\\0" >> ${DIR}/login`, starts],
        [`: > ${yaml}`, settings],
        [`sed -i "" "s/^  server:/server:/" ${yaml}`, settings],
        [`sed -i "" "s/program:/# program:/" ${yaml}`, settings],
        [`sed -i "" "s/[.]gguf/&2/" ${yaml}`, settings],
        [`sed -i "" "s/llama-server/&2/" ${yaml}`, settings],
      ] as const) {
        saysWrong(change, wrong);
        for (const file of ["node", "llama-server", "keys", "login", "agents/agent-a/bob.yaml"]) {
          back(file);
        }
        asRoot(`chmod 755 ${DIR}/login`);
      }
      // A login file that ends early, and a writer that fails at the same place.
      asRoot(`head -n 5 ${root}/good/login > ${DIR}/login`);
      const early = after(half("printf", '*"google sign-in"*', 5), "check");
      expect([early.code, early.text]).toEqual([1, expect.stringContaining(`WRONG  ${starts}`)]);
      back("login");
      // Each line of the rule, with another value.
      for (const [line, value] of [
        ["AuthorizedKeysFile", "/etc/other"],
        ["AuthorizedKeysCommand", "/usr/bin/true"],
        ["TrustedUserCAKeys", "/etc/other"],
        ["AuthenticationMethods", "any"],
        ["ForceCommand", "/usr/bin/true"],
        ["DisableForwarding", "no"],
        ["PermitUserRC", "yes"],
        ["ClientAliveInterval", "16"],
        ["ClientAliveCountMax", "4"],
      ] as const) {
        saysWrong(`sed "s|  ${line} .*|  ${line} ${value}|" ${root}/rule > ${RULE}`, rule);
      }
      asRoot(`cat ${root}/rule > ${RULE}`);
      saysWrong(`chmod g+w ${RULE}`, programs);
      asRoot(`chmod g-w ${RULE}`);
      // What sshd reads before the rule, although it says nothing about a login from here.
      const first = `${dirname(RULE)}/00-other`;
      const far = "Match Address 203.0.113.7\\n  ForceCommand /usr/bin/true\\n";
      saysWrong(`printf "${far}" > ${first}`, rule);
      asRoot(`rm ${first}; cp ${SSHD} ${root}/sshd_config`);
      saysWrong(`(echo Compression no; cat ${root}/sshd_config) > ${SSHD}`, rule);
      asRoot(`cat ${root}/sshd_config > ${SSHD}`);
      // A folder above is not the script's: `check` says so. It changes nothing, there or in its own.
      asRoot(`chmod g+w ${dirname(RULE)}; chmod 700 ${DIR}`);
      const loose = machine();
      saysWrong("true", programs);
      expect(machine()).toBe(loose);
      asRoot(`chmod g-w ${dirname(RULE)}; chmod 755 ${DIR}`);
      saysWrong(`chmod g+w ${SSHD}`, programs);
      asRoot(`chmod g-w ${SSHD}`);
      const other = script(words.replace("agent-a", "agent-b"), "y\n");
      expect(other.text).toContain("belongs to agent-a");
      const well = script("check");
      expect([well.code, well.text]).toEqual([0, expect.not.stringContaining("WRONG")]);
      expect(well.text).toContain("\nReady: ssh _bobtalk@");
      expect(well.text.includes(`ok     ${entry}`)).toBe(hasList);
      expect(machine()).toBe(ready);
      expect(policy()).toBe(signedIn);
    },
    LIMIT,
  );

  it(
    "changes: another key, client and grant request take the place of the old ones, and the token stays",
    () => {
      const client = `${LIVE}/.bob/host/google/oauth-client.json`;
      const answer = "the input from the other program ended, failed or exceeded";
      const other = {
        "key.pub": readFileSync(join(root, "keys/second.pub"), "utf8"),
        "oauth-client.json": readFileSync(join(root, "whole/oauth-client.json"), "utf8").replace(
          "client-secret-a",
          "client-secret-b",
        ),
        "grant.json": readFileSync(join(root, "whole/grant.json"), "utf8").replace(
          '"summary"',
          '"summary","location"',
        ),
      };
      asRoot(`chmod 644 ${client}`);
      changed("whole", other, done);
      expect(asRoot(`cat ${client}`).text).toBe(other["oauth-client.json"]);
      expect(asRoot(`stat -f %Sp ${client} ${LIVE}/grant.json`).text).toBe(
        "-rw-------\n-rw-------\n",
      );
      expect(asRoot(`cat ${LIVE}/grant.json`).text).toBe(other["grant.json"]);
      expect(run(["ssh", "talk", "id"]).text).toContain("Permission denied");
      expect(run(["ssh", "second", "id"]).text).toContain(answer);
      done(words);
      expect(run(["ssh", "second", "id"]).text).toContain("Permission denied");
      expect(run(["ssh", "talk", "id"]).text).toContain(answer);
      expect(policy()).toBe(signedIn);
    },
    LIMIT,
  );

  it(
    "a command that fails is no answer, also with the right words",
    () => {
      const says = "macOS does not say";
      const unread = `the record in ${DIR} cannot be read`;
      const first = "the rule's file is the first that sshd reads";
      const login = "the account can run the login file";
      const wrong = (...lines: string[]) => lines.map((line) => `WRONG  ${line}`);
      const kept = () => asRoot(`cat ${DIR}/keys ${GRANT}/policy.json`).text;
      const both = kept();
      for (const [broken, then, said] of [
        ["dscl() { return 70; }", "remove", [says]],
        ["dscl() { return 70; }", words, [says]],
        ["dscl() { return 70; }", "check", [says]],
        [half("dscl", "*UniqueID"), "remove", [`${says} which numbers`]],
        [half("dscl", "*RealName"), "remove", [`${says} whose account`]],
        [half("cat", "*/made"), "remove", [unread]],
        [half("sed", "*account*"), "remove", [unread]],
        [half("head", "*/made"), words, [unread]],
        [half("cat", "*/agent"), words, [`${DIR}/agent cannot be read`]],
        [half("stat", "*/made", 1), "remove", [`${says} whose ${DIR}`]],
        [half("stat", `"-f %u ${LIVE}"`), words, [`${says} whose ${LIVE}`]],
        [half("shasum", "*"), "remove", [`${RULE} cannot be read`]],
        // `check` goes on after a WRONG, so one run can have more than one of them.
        [
          [
            ...[half("awk", "*tolower*"), half("find", `*"-maxdepth 0 -user"*`)],
            ...[
              half("cat", "*/keys"),
              half("cmp", "*"),
              half("dscl", "*IsHidden*"),
              half("dseditgroup", "*"),
            ],
          ].join("; "),
          "check",
          wrong(
            ...["the account's home belongs to it", "the account is hidden", "the key file", login],
            ...[first, ...(hasList ? ["the account is in"] : [])],
          ),
        ],
        [half("cat", '""'), "check", wrong(login)],
      ] as const) {
        const { code, text } = after(broken, then);
        expect([broken, then, code, text]).toEqual([
          ...[broken, then, 1],
          expect.not.stringMatching(/^(Ready|Removed)/m),
        ]);
        for (const one of said)
          expect([broken, text]).toEqual([broken, expect.stringContaining(one)]);
        expect(machine()).toBe(ready);
        expect(kept()).toBe(both);
      }
      // `remove` shuts the key out before it ends the programs. The next `setup` lets it in again.
      const deaf = after("pkill() { return 3; }", "remove");
      expect([deaf.code, deaf.text]).toEqual([1, expect.stringContaining("could not be ended")]);
      expect(asRoot(`cat ${DIR}/keys`)).toEqual({ code: 0, text: "" });
      expect(run(["ssh", "talk", "id"]).text).toContain("Permission denied (publickey).");
      expect(machine()).toBe(ready);
      expect(policy()).toBe(signedIn);
      // Without the account nothing can revoke. So `remove` without `--without-revoke` keeps a home that
      // holds a grant, until `setup` has made the account again.
      if (hasList) asRoot("dseditgroup -o edit -d _bobtalk -t user com.apple.access_ssh");
      const temp = temporary();
      asRoot("dscl . -delete /Users/_bobtalk");
      const orphan = machine();
      const { code, text } = script("remove");
      expect([code, text]).toEqual([1, expect.stringContaining("there can be a grant in")]);
      // A search that fails has found out nothing.
      const record = asRoot(`cat ${DIR}/made`).text;
      const blind = after(blindFor(LIVE), "remove");
      expect([blind.code, blind.text]).toEqual([
        1,
        expect.stringContaining("could not be searched"),
      ]);
      expect(machine()).toBe(orphan);
      expect(policy()).toBe(signedIn);
      expect(asRoot(`cat ${DIR}/made`).text).toBe(record);
      done(words);
      expect(run(["ssh", "talk", "id"]).text).toContain("the input from the other program ended");
      // To macOS this is another account: with its own id, and with its own folder for temporary files.
      ready = machine();
      asRoot(`rm -rf ${temp}`);
      expect(policy()).toBe(signedIn);
      expect(revoked()).toEqual([]);
    },
    LIMIT,
  );

  it(
    "is cut in a second `setup`: the token stays, bob can revoke, and the next one makes it whole",
    async () => {
      const node = readFileSync(join(root, "whole/node"), "utf8");
      for (const [command, time] of [
        ["mv*new/*part*", 1],
        ["mv*new/*part*", 3],
        ["mv*new/old-*", 1],
        ["mv*new/?1*DIR/?1?", 1],
        ["mv*new/?1*DIR/?1?", 2],
        ["mv*sshd_config.d*RULE?", 1],
        ["as*umask*", 1],
        ["as*umask*", 2],
        ["rm*DIR/new?", 2],
      ] as const) {
        changed("whole", { node: `${node}# another one\n` }, (seal) => {
          isCut([command, time], cutBefore(command, seal, time));
        });
        expect(policy()).toBe(signedIn);
        // The answer `n` leaves what was there, and that has a bob.
        expect(script(words, "n\n").code).toBe(1);
        expect(asRoot(`test -e ${DIR}/bob/bin/bob`).code).toBe(0);
        done(words);
        expect(machine()).toBe(ready);
        expect(policy()).toBe(signedIn);
      }
      expect(await talk("still there?")).not.toContain("Signed in as");
    },
    LIMIT,
  );

  it(
    "removes: ends the talk, and stays until Google has taken back every access that is there",
    async () => {
      const open = await openTalk();
      const number = asRoot("id -u _bobtalk").text.trim();
      const temp = temporary();
      // What a second sign-in leaves that was killed before its last step: the new token is in the .tmp.
      const killed = (token: string) =>
        asAccount(
          `umask 077; sed s/refresh-1/${token}/ ${GRANT}/policy.json > ${GRANT}/policy.json.tmp`,
        );
      killed("refresh-2");
      asRoot(`touch ${LIVE}/offline`);
      const early = script("remove");
      expect([early.code, early.text]).toEqual([1, expect.stringContaining("The account stays.")]);
      expect(await open.ends()).not.toBe(0);
      expect(asRoot("id _bobtalk").code).toBe(0);
      expect(run(["ssh", "talk", "id"]).text).toContain("Permission denied (publickey).");
      expect(revoked()).toEqual([]);
      // Then another one is killed. Its token must not take the place of the ones before.
      asRoot(`rm ${LIVE}/offline`);
      killed("refresh-3");
      // Three grants now: the ordinary one, the one that was aside, the .tmp. A search that fails has
      // found out nothing. What could be a grant in the folder of another agent is not for this bob to
      // revoke.
      const grants = () => asRoot(`grep -H "" ${GRANT}/policy.json*`).text;
      const three = grants();
      for (const n of [1, 2, 3]) expect(three).toContain(`refresh-${n}`);
      for (const blind of [half("find", `*" -path "*`), half("find", `*" -type l "*`, 1)]) {
        const { code, text } = after(blind, "remove");
        const said = "could not be searched for a grant. The account stays.";
        expect([blind, code, text]).toEqual([blind, 1, expect.stringContaining(said)]);
        expect(grants()).toBe(three);
        expect(revoked()).toEqual([]);
      }
      // Nobody sees the home, and the search in /Users fails, names it all the same, or finds it in
      // other letters.
      const names = `find() { if [ "$1" = ${dirname(LIVE)} ]; then echo ${LIVE}; else command find "$@"; fi; }`;
      const others = asRoot("mktemp -d").text.trim();
      asRoot(`mkdir ${others}/_BobTalk`);
      const letters = `find() { [ "$1" != ${dirname(LIVE)} ] || { shift; set -- ${others} "$@"; }; command find "$@"; }`;
      for (const broken of [blindFor(dirname(LIVE)), names, letters]) {
        asRoot(`mv ${LIVE} ${LIVE}-away`);
        const { code, text } = after(broken, "remove");
        asRoot(`mv ${LIVE}-away ${LIVE}`);
        const said = expect.stringContaining(`macOS does not say whether ${LIVE} is there`);
        expect([broken, code, text]).toEqual([broken, 1, said]);
        expect(grants()).toBe(three);
        expect(revoked()).toEqual([]);
      }
      asRoot(`rm -r ${others}`);
      const agentB = `${dirname(GRANT)}/agent-b`;
      asAccount(`umask 077; mkdir ${agentB}; cat > ${agentB}/policy.json`, signedIn);
      const stranger = script("remove");
      expect([stranger.code, stranger.text]).toEqual([
        1,
        expect.stringContaining(
          `${agentB}/policy.json could hold a grant, and that is not where bob writes the one of agent-a`,
        ),
      ]);
      expect(asRoot(`cat ${agentB}/policy.json`).text).toBe(signedIn);
      expect(grants()).toBe(three);
      expect(revoked()).toEqual([]);
      asRoot(`rm -r ${agentB}`);
      // The names of bob in other letters: on a case-insensitive volume a revoke would take or lose them.
      // Then names that neither bob nor the script gives, and other places in the home.
      const google = dirname(GRANT);
      const odd = "could hold a grant, and that is not where bob writes the one of agent-a";
      const misplaced = [
        // Three files are in these two, and macOS names any of them first.
        [`${LIVE}/.bob`, `${LIVE}/.Bob`, odd],
        [google, `${google}-old`, odd],
        ...[
          ["policy.json", `${GRANT}/Policy.json`],
          ["policy.json.tmp", `${GRANT}/policy.json.TMP`],
          ["policy.json.tmp", `${GRANT}/policy.json.CUT.1.1`],
          ["policy.json.tmp", `${GRANT}/policy.json.cut.x.1`],
          ["policy.json.tmp", `${GRANT}/policy.json.cut.1.x`],
          ["policy.json.tmp", `${GRANT}/policy.json.bak`],
          ["policy.json", `${google}/policy.json`],
          ["policy.json", `${LIVE}/policy.json`],
        ].map(([name, to]) => [`${GRANT}/${name}`, to, `${to} ${odd}`]),
        // With a line break at its end it would look like the right one.
        [`${GRANT}/policy.json`, `${GRANT}/policy.json\n`, "could not be searched for a grant"],
        // A link in the place of each folder on the way: the search does not look behind it.
        ...[`${LIVE}/.bob`, `${LIVE}/.bob/host`, google, GRANT].map((link) => [
          ...[link, `${LIVE}-away`, `${link} ${odd}`],
        ]),
      ];
      for (const [from, to, said] of misplaced) {
        const isLink = to === `${LIVE}-away`;
        const link = isLink ? ` && ln -s ${to} ${from}` : "";
        expect(asRoot(`mv ${from} "${to}"${link}`).code).toBe(0);
        const { code, text } = script("remove");
        expect([to, code, text]).toEqual([to, 1, expect.stringContaining(`${said}`)]);
        expect(asRoot(`${isLink ? `rm ${from} && ` : ""}mv "${to}" ${from}`).code).toBe(0);
        expect(grants()).toBe(three);
        expect(revoked()).toEqual([]);
      }
      // While another account has the same number, the grants stay, too.
      const doubled = after(twin(number, "last"), "remove --without-revoke");
      expect([doubled.code, doubled.text]).toEqual([1, expect.stringContaining(twoWithOne)]);
      expect(grants()).toBe(three);
      expect(revoked()).toEqual([]);
      // A program that does not end when it is asked to.
      const loop = "n=0; while [ $n -lt 600 ]; do n=$((n+1)); sleep 1; done >/dev/null 2>&1 &";
      const deaf = asAccount("sh", `trap "" TERM\n${loop}\necho $!\n`).text.trim();
      expect(asRoot(`ps -p ${deaf}`).code).toBe(0);
      // On a case-insensitive volume, a home whose name has got other letters is still the home.
      const users = dirname(LIVE);
      expect(
        asRoot(`mv ${LIVE} ${users}/_BobTalk && find ${users} -maxdepth 1 -name _BobTalk`),
      ).toMatchObject({ code: 0, text: `${users}/_BobTalk\n` });
      // macOS names the files in any order. The one whose place the others take is always first.
      const late = after('find() { command find "$@" | sort -r; }', "remove");
      expect([late.code, late.text]).toEqual([
        0,
        expect.stringContaining(
          `Removed: ${hasList ? "the entry for Remote Login, " : ""}the account _bobtalk, its login rule, its home, ${DIR}.`,
        ),
      ]);
      expect(revoked()).toEqual(["1//refresh-1", "1//refresh-2", "1//refresh-3"]);
      expect(machine()).toBe(before);
      isGone(temp);
      expect(asRoot(`ps -p ${deaf}`).code).toBe(1);
      expect(asRoot(`find /private /Users/Shared -xdev -user ${number} 2>/dev/null`).text).toBe("");
      const unseen = after(blindFor(dirname(DIR)), "remove");
      const said = `macOS does not say whether ${DIR} is there`;
      expect([unseen.code, unseen.text]).toEqual([1, expect.stringContaining(said)]);
      expect(script("remove").text).toBe("There is nothing of this script to remove.\n");
    },
    LIMIT,
  );

  it(
    "is cut in `remove`: the next one revokes what is left and removes the rest",
    () => {
      const write = (file: string, text: string) =>
        asAccount(`umask 077; mkdir -p ${GRANT}; cat > ${GRANT}/${file}`, text);
      // Before the revoke, after it, and when the account is gone already.
      for (const [command, tokens] of [
        ["as*google*revoke*", ["1//refresh-1"]],
        ["as*rm*-rf*grant*", ["1//refresh-1"]],
        ["dscl*-delete*", ["1//refresh-1"]],
        ["gone=*account*", ["1//refresh-1"]],
      ] as const) {
        done(words);
        write("policy.json", signedIn);
        const temp = temporary();
        isCut(command, cutBefore(command, "remove"));
        // Before the account goes, its folder for temporary files is in the record. So the next run finds
        // it there, also when macOS does not name it again.
        if (command === "gone=*account*") {
          const { code, text } = after(half("sed", "*var/folders*"), "remove");
          const said = `the record in ${DIR} cannot be read`;
          expect([code, text]).toEqual([1, expect.stringContaining(said)]);
          expect(asRoot(`ls -d ${temp} ${DIR}/made`).code).toBe(0);
        }
        const next = command === "dscl*-delete*" ? after(mute, "remove") : script("remove");
        expect([command, next]).toMatchObject([command, { code: 0 }]);
        expect([command, revoked()]).toEqual([command, [...tokens]]);
        expect(machine()).toBe(before);
        isGone(temp);
      }
      // A second `setup` that was cut while the old bob was aside: `remove` puts it back and revokes.
      done(words);
      write("policy.json", signedIn);
      const node = readFileSync(join(root, "whole/node"), "utf8");
      changed("whole", { node: `${node}# another one\n` }, (seal) => {
        isCut("the old bob is aside", cutBefore("mv*new/?1*DIR/?1?", seal));
      });
      expect(asRoot(`ls ${DIR}/bob`).code).not.toBe(0);
      expect(script("remove")).toMatchObject({ code: 0 });
      expect(revoked()).toEqual(["1//refresh-1"]);
      expect(machine()).toBe(before);
      // A killed sign-in can leave a .tmp alone, and also half of one: bob finds no token in that.
      done(words);
      write("policy.json.tmp", signedIn.replace("refresh-1", "refresh-4"));
      // Here macOS does not name the folder for temporary files, and it is not in the record: it stays.
      const unnamed = temporary();
      expect(asRoot(`grep "^temp " ${DIR}/made`)).toEqual({ code: 1, text: "" });
      expect(after(mute, "remove")).toMatchObject({ code: 0 });
      expect(asRoot(`ls -d ${unnamed} && rm -rf ${unnamed}`).code).toBe(0);
      expect(revoked()).toEqual(["1//refresh-4"]);
      expect(machine()).toBe(before);
      // One that cannot be moved into its place stays as it is, and bob is not asked for it.
      done(words);
      const second = signedIn.replace("refresh-1", "refresh-5");
      write("policy.json", signedIn);
      write("policy.json.cut.1.1", second);
      asRoot(`chflags uchg ${GRANT}/policy.json.cut.1.1`);
      const fixed = script("remove");
      expect([fixed.code, fixed.text]).toEqual([
        1,
        expect.stringMatching(/cut\.1\.1 could not be moved, .* The account stays\./),
      ]);
      expect(fixed.text.match(/^bob google revoke agent-a$/gm)).toHaveLength(1);
      expect(asRoot(`cat ${GRANT}/policy.json.cut.1.1`).text).toBe(second);
      expect(revoked()).toEqual(["1//refresh-1"]);
      asRoot(`chflags nouchg ${GRANT}/policy.json.cut.1.1`);
      expect(script("remove")).toMatchObject({ code: 0 });
      expect(revoked()).toEqual(["1//refresh-5"]);
      done(words);
      write("policy.json.tmp", signedIn.slice(0, 40));
      for (const _ of [1, 2]) {
        const { code, text } = script("remove");
        expect([code, text]).toEqual([1, expect.stringContaining("The account stays.")]);
      }
      // With `--without-revoke` such a name gets its line. The file is not moved for it, and Google is not
      // asked. On a case-insensitive volume bob takes the first one for its own .tmp and clears it away.
      const names = ["policy.json.TMP", "policy.json.bak"];
      for (const name of names) write(name, second);
      const { code, text } = script("remove --without-revoke");
      expect([code, text]).toEqual([
        0,
        expect.stringContaining("myaccount.google.com/connections"),
      ]);
      for (const name of names) {
        expect(text).toContain(`${GRANT}/${name} could hold a grant, and that is not where bob`);
        expect(text).not.toContain(`${name} could not be moved`);
      }
      expect(revoked()).toEqual([]);
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "removes without Google's word only when it is told to",
    () => {
      done(small);
      // In a folder of root the account cannot move the file aside; in its own the revoke fails.
      asRoot(`mkdir -p ${GRANT}; touch ${GRANT}/policy.json.tmp`);
      for (const owner of ["root", "_bobtalk"]) {
        asRoot(`chown -R ${owner} ${GRANT}`);
        const { code, text } = script("remove");
        expect([owner, code, text]).toEqual([
          ...[owner, 1],
          expect.stringContaining("The account stays."),
        ]);
        expect(asRoot("id _bobtalk").code).toBe(0);
      }
      asRoot(
        `mv ${GRANT}/policy.json ${GRANT}/policy.json.tmp; touch ${GRANT}/Policy.json; chown root ${GRANT}`,
      );
      const agentB = `${dirname(GRANT)}/agent-b/policy.json`;
      asRoot(`mkdir ${dirname(agentB)}; touch ${agentB}`);
      // A folder for temporary files that macOS does not let go stays, and `remove` goes on.
      const temp = temporary();
      const kept = after(
        `rm() { case "$*" in "-rf /var/folders/"*) return 1;; esac; command rm "$@"; }`,
        "remove --without-revoke",
      );
      expect([kept.code, kept.text]).toEqual([0, expect.stringContaining(`macOS keeps ${temp}`)]);
      expect(kept.text).toContain("myaccount.google.com/connections");
      // What is not where bob writes it is named, and nothing is moved for it.
      for (const file of [agentB, `${GRANT}/Policy.json`]) {
        expect(kept.text).toContain(`${file} could hold a grant, and that is not where bob writes`);
        expect(kept.text).not.toContain(`${file} could not be moved`);
      }
      expect(kept.text).toContain("Removed: ");
      expect(asRoot(`ls -d ${DIR}`).code).not.toBe(0);
      expect(asRoot(`ls -d ${temp}`).code).toBe(0);
      asRoot(`rm -rf ${temp}`);
      expect(machine()).toBe(before);
      done(small);
      if (hasList) {
        const full = machine();
        const no = "echo no _bobtalk is NOT a member of com.apple.access_ssh; return";
        for (const answer of [
          ...["echo no; return 70", "echo no; return 67", "return 0"],
          ...[`${no} 0`, `${no} 70`, `echo error; ${no} 67`],
        ]) {
          const { code, text } = after(`dseditgroup() { ${answer}; }`, "remove");
          const said = expect.stringContaining("macOS does not say");
          expect([answer, code, text]).toEqual([answer, 1, said]);
          expect(machine()).toBe(full);
        }
      }
      // It also goes on when nobody can say whether there is a grant.
      asRoot(`mkdir -p ${GRANT}; touch ${GRANT}/policy.json`);
      const blind = after(blindFor(LIVE), "remove --without-revoke");
      expect([blind.code, blind.text]).toEqual([
        0,
        expect.stringMatching(
          /could not be searched for a grant\..* myaccount\.google\.com\/connections/,
        ),
      ]);
      expect(blind.text).toContain("Removed: ");
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "stops before the account, its home or the rule when sshd would read another line first",
    () => {
      const folder = dirname(RULE);
      asRoot(`cp ${SSHD} ${root}/sshd_config`);
      for (const [make, unmake] of [
        [
          `printf "Match User _bobtalk\\n  ForceCommand /usr/bin/true\\n" > ${folder}/00-other`,
          `rm ${folder}/00-other`,
        ],
        [
          `printf "Match Address 203.0.113.7\\n  ForceCommand /usr/bin/true\\n" > ${folder}/00-other`,
          `rm ${folder}/00-other`,
        ],
        [
          `(echo Compression no; cat ${root}/sshd_config) > ${SSHD}`,
          `cat ${root}/sshd_config > ${SSHD}`,
        ],
      ] as const) {
        asRoot(make);
        const then = outside();
        const { code, text } = script(small, "y\n");
        expect([make, code, text]).toEqual([
          ...[make, 1],
          expect.stringContaining("sshd would not take the rule first and whole"),
        ]);
        expect(outside()).toBe(then);
        asRoot(unmake);
      }
      // sshd refuses the whole configuration for one wrong line, also far behind the rule. That is one
      // command, because until the line has gone again nobody can log in.
      const then = outside();
      const { code, text } = asRoot(
        `cp ${SSHD} ${root}/sshd_config; echo NoSuchOption yes >> ${SSHD}; sh ${SCRIPT} ${small}; code=$?;
          cat ${root}/sshd_config > ${SSHD}; exit $code`,
        "y\n",
      );
      expect([code, text]).toEqual([
        1,
        expect.stringContaining("sshd would not take the rule first and whole"),
      ]);
      expect(outside()).toBe(then);
      // Without an id for the account there is no account, and no record of one.
      const noId = "macOS gives no id for the account";
      for (const [broken, said] of [
        ["uuidgen() { return 1; }", noId],
        ["uuidgen() { :; }", noId],
        ["uuidgen() { echo 1234; return 1; }", noId],
        [half("awk", "*tolower*"), "sshd would not take the rule first and whole"],
        [blindFor(folder), `macOS does not say whether ${RULE} is there`],
        [
          `sed() { case "$*" in *"^account"*) return 70;; esac; command sed "$@"; }`,
          `the record in ${DIR} cannot be read`,
        ],
      ] as const) {
        const { code, text } = after(broken, small);
        expect([broken, code, text]).toEqual([broken, 1, expect.stringContaining(said)]);
        expect(outside()).toBe(then);
        expect(asRoot(`cat ${DIR}/made`).text).not.toMatch(/^account/m);
      }
      // A later file cannot replace these two `none` settings for the tested connection.
      const later = `${folder}/zz-other`;
      const keys = "AuthorizedKeysCommand /usr/bin/true\\n  AuthorizedKeysCommandUser nobody";
      asRoot(
        `printf "Match User _bobtalk\\n  ${keys}\\n  TrustedUserCAKeys /etc/other\\n" > ${later}`,
      );
      done(small);
      const said = asRoot("/usr/sbin/sshd -T -C user=_bobtalk,host=h,addr=203.0.113.7").text;
      expect(said).toMatch(/^authorizedkeyscommand none$/im);
      expect(said).toMatch(/^trustedusercakeys none$/im);
      asRoot(`rm ${later}`);
      expect(script("remove")).toMatchObject({ code: 0 });
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "leaves foreign things alone after a cut run",
    () => {
      // Each `setup` goes on where the one before was cut.
      const foreign = "is there, but not from this script";
      const refused = (
        command: string,
        said: string,
        make: string,
        unmake: string,
        first?: string,
      ) => {
        expect([command, asRoot(make).code]).toEqual([command, 0]);
        const all = () =>
          `${machine()}${asRoot(`cat ${DIR}/made ${DIR}/keys ${LIVE}/letter; ls -lnRT ${DIR} ${LIVE}`).text}`;
        const other = all();
        for (const next of [small, "remove", "remove --without-revoke"]) {
          const { code, text } = first ? after(first, next) : script(next, "y\n");
          expect([command, next, code, text]).toEqual([
            ...[command, next, 1],
            expect.stringContaining(said),
          ]);
          expect(all()).toBe(other);
        }
        asRoot(unmake);
      };
      for (const [command, what, make, unmake] of [
        [
          "mv*sshd_config.d*RULE?",
          `the file ${RULE}`,
          `echo "# of others" > ${RULE}`,
          `rm ${RULE}`,
        ],
        [
          "dscl*RealName*Private*",
          "the account _bobtalk",
          "dscl . -create /Users/_bobtalk RealName Another",
          "dscl . -delete /Users/_bobtalk",
        ],
        // The account has no number yet. A foreign directory has the number that it would get.
        [
          "dscl*UniqueID*id?",
          `the home ${LIVE}`,
          `id=499; while dscl . -list /Users UniqueID | grep -qw $id; do id=$((id - 1)); done;
            mkdir ${LIVE}; echo mine > ${LIVE}/letter; chown $id ${LIVE};
            [ $(stat -f %u ${LIVE}) = $id ]`,
          `rm -r ${LIVE}`,
        ],
        // Nobody has this number, and it is not in the record.
        [
          "mv*new/home*LIVE?",
          `the home ${LIVE}`,
          `mkdir ${LIVE}; echo mine > ${LIVE}/letter; chown 31999 ${LIVE}`,
          `rm -r ${LIVE}`,
        ],
        [
          "mv*new/home*LIVE?",
          `the home ${LIVE}`,
          `mkdir ${dirname(LIVE)}/_BobTalk; echo mine > ${dirname(LIVE)}/_BobTalk/letter`,
          `rm -r ${dirname(LIVE)}/_BobTalk`,
        ],
      ] as const) {
        isCut(command, cutBefore(command, small));
        refused(command, `${what} ${foreign}`, make, unmake);
      }
      expect(script("remove")).toMatchObject({ code: 0 });
      expect(machine()).toBe(before);
      done(small);
      const number = asRoot("id -u _bobtalk").text.trim();
      // Another account has the number, too. To macOS the two would be one. The other key in the folder
      // does not come in.
      const same = twin(number, "first");
      const key = readFileSync(join(root, "keys/second.pub"), "utf8");
      const two = "two accounts with one number";
      changed("small", { "key.pub": key }, () =>
        refused(two, `${twoWithOne}: ${number}.`, "true", "true", same),
      );
      const { code, text } = after(same, "check");
      expect([code, text]).toEqual([
        1,
        expect.stringContaining("WRONG  no other account has its number"),
      ]);
      // When the script's account gets a new number and another one the old, the home is the other one's
      // to macOS.
      const own = "dscl . -create /Users/_bobtalk UniqueID";
      const other = "dscl . -create /Users/_a_bobtalk";
      refused(
        "our new number",
        `the home ${LIVE} ${foreign}`,
        `${own} 31998 && ${other} && ${other} UniqueID ${number}`,
        `${other} UniqueID ${number}${number} && ${own} ${number}`,
      );
      // The other one has a number now that only begins and ends like the script's: that is another one.
      // `remove` is cut when the account and its home are gone. Then the other one gets the number, and a
      // home in this place.
      const late = "find*DIR*exec*";
      isCut(late, cutBefore(late, "remove"));
      refused(
        late,
        `the home ${LIVE} ${foreign}`,
        `${other} UniqueID ${number}; mkdir ${LIVE}; echo mine > ${LIVE}/letter; chown ${number} ${LIVE}`,
        `dscl . -delete /Users/_a_bobtalk; rm -r ${LIVE}`,
      );
      // With nobody else on the number the home is the script's.
      asRoot(`mkdir ${LIVE}; chown ${number} ${LIVE}`);
      expect(script("remove")).toMatchObject({ code: 0 });
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "is cut before the steps of a list and before every so many commands: the next run finishes",
    () => {
      // Before each command: where the folder is, the record is in it.
      const look = `if [ -e ${DIR} ]; then read -r l 2>/dev/null <${DIR}/made || l=; case \\$l in private-talk-account.sh*) ;; *) echo NOBODYS >&9;; esac; fi`;
      for (const action of [small, "remove"]) {
        const { code, text } = after(`set -T; trap "${look}" DEBUG`, action);
        expect([code, text]).toEqual([0, expect.not.stringContaining("NOBODYS")]);
        expect(text).toContain("COMMANDS 0");
      }
      const cut = (start: string, action: string, command: string, next: string, time = 1) => {
        script(start, "y\n");
        const temp = action === "remove" ? temporary() : undefined;
        isCut([command, next], cutBefore(command, action, time));
        expect([command, next, script(next, "y\n")]).toMatchObject([command, next, { code: 0 }]);
        expect(script("remove")).toMatchObject({ code: 0 });
        expect(machine()).toBe(before);
        if (temp !== undefined) isGone(temp);
      };
      for (const next of [small, "remove"]) {
        for (const [command, time] of [
          ["mv*new*DIR?", 1],
          ["chown*made?", 1],
          ["echo*mark*made?", 1],
          ["echo*sum*made?", 1],
          ["mv*new/*part*", 1],
          ["mv*sshd_config.d*RULE?", 1],
          ["dscl*RealName*Private*", 1],
          ["echo*number*made?", 1],
          ["dscl*UniqueID*id?", 1],
          ["dscl*PrimaryGroupID*", 1],
          ["mv*new/home*LIVE?", 1],
          ["chown*LIVE?", 1],
          ["as*umask*", 1],
          ["rm*DIR/new?", 2],
        ] as const) {
          cut("remove", small, command, next, time);
        }
        for (const command of hasList ? ["echo*entry*made?", "dseditgroup*-a*"] : []) {
          cut("remove", small, command, next);
        }
      }
      for (const command of ["end_all*KILL*", "rm*-f*RULE?", "rm*-rf*temp?", "mv*DIR*old/?"]) {
        cut(small, "remove", command, "remove");
      }
      for (const command of ["dscl*-delete*", "rm*-rf*LIVE?", "find*DIR*exec*", "rm*-rf*old?"]) {
        cut(small, "remove", command, small);
      }
      for (const [action, start] of [
        [small, "remove"],
        ["remove", small],
      ] as const) {
        script(start, "y\n");
        const last = Number(/COMMANDS (\d+)$/m.exec(cutAt(0, action).text)?.[1]);
        expect(last).toBeGreaterThan(40);
        const step = Math.ceil(last / 6);
        // The runs differ by a command or two, so the sample ends before the last ones.
        for (let n = 4; n < last - 3; n += step) {
          script(start, "y\n");
          isCut([action, n], cutAt(n, action));
          if (n % 2 === 0) done(small);
          expect(script("remove")).toMatchObject({ code: 0 });
          expect(machine()).toBe(before);
        }
        script("remove");
      }
    },
    LIMIT,
  );
});
