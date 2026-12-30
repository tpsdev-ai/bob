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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { terminal } from "./terminal-613.js";

const DIR = "/Library/bob-talk";
const LIVE = "/Users/_bobtalk";
const RULE = "/private/etc/ssh/sshd_config.d/bob-talk.conf";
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
/** As root, from a login with ssh: that has no rights beyond those on anybody's Mac. The command
 *  has no single quote in it. */
const asRoot = (command: string, typed = "") =>
  run(["ssh", "here", `sudo sh -c '${command}'`], typed);
const script = (words: string, typed = "") => asRoot(`sh ${SCRIPT} ${words}`, typed);
/** Kills the script before its command number `n`, and then says `CUT`; else how many it has run. */
const cutAt = (n: number, words: string) =>
  asRoot(
    `exec 9>&1; set -T; n=0; trap "n=\\$((n+1)); [ \\$n -ne ${n} ] || { echo CUT >&9; kill -9 \\$\\$; }" DEBUG; set -- ${words}; . ${SCRIPT}; echo COMMANDS $n >&9`,
    "y\n",
  );
/** What the script may change, in words that have no time in them. macOS keeps an empty line for the
 *  members of the list after the last one has gone. */
const machine = () => {
  const { text } = asRoot(
    `find /Library /Users /private/etc/ssh /private/etc/ssh/sshd_config.d -maxdepth 1 -print0 | sort -z |
      xargs -0 stat -f "%N %Su %Sg %Sp"; cat /etc/ssh/sshd_config.d/*; dscl . -list /Users UniqueID;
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
  for (const name of ["person", "planted"]) {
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
  const names = ["node", "bob.tgz", "llama-server", "model.gguf", "bob.yaml", "grant.json"];
  const sum = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const sums = [...names, "oauth-client.json"]
    .map((part) => `${sum(readFileSync(join(at, part)))}  ${part}\n`)
    .join("");
  writeFileSync(join(at, "SHA256SUMS"), sums);
  return `setup agent-a ${at} ${sum(sums)}`;
}

describe.skipIf(process.env.BOB_ACCOUNT_PROOFS !== "1")("private-talk-account.sh (bob#613)", () => {
  const whole = () =>
    folder(
      "whole",
      process.env.BOB_ACCOUNT_PACKAGE ?? "",
      `exec ${DIR}/bob/real-node --import ${DIR}/bob/false-google.mjs "$@"`,
      `[ "$1" = --version ] || exec ${DIR}/node ${DIR}/bob/model-program.mjs ${LIVE} answers "$@"`,
    );
  const cleanups: Array<() => unknown> = [];
  beforeAll(laptop);
  afterAll(async () => {
    for (const cleanup of cleanups) await cleanup();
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
  let words = "";
  let before = "";
  let ready = "";
  let small = "";

  it(
    "makes: only after `y`, and everything is as it must be",
    () => {
      // Another account has the number that the script would take first.
      const other = "dscl . -create /Users/_bobother";
      asRoot(`${other}; ${other} UniqueID 499`);
      before = machine();
      const administratorBefore = administrator();
      expect(administratorBefore).toMatch(/^AuthorizedKeysFile /im);
      words = whole();
      const no = script(words, "n\n");
      expect([no.code, no.text]).toEqual([
        1,
        expect.stringContaining("Nothing was changed outside"),
      ]);
      const [, sum] = run(["ssh-keygen", "-lf", join(root, "keys/person.pub")]).text.split(" ");
      expect(sum).toStartWith("SHA256:");
      expect(no.text).toContain(` ${sum} `);
      expect(outside()).toBe(before);
      const yaml = join(root, "whole/bob.yaml");
      const good = readFileSync(yaml, "utf8");
      writeFileSync(yaml, `${good}# more`);
      expect(script(words, "y\n").text).toContain("bob.yaml is not the file that SHA256SUMS lists");
      expect(outside()).toBe(before);
      writeFileSync(yaml, good);
      const otherSum = words.replace(/\w+$/, "0".repeat(64));
      expect(script(otherSum, "y\n").text).toContain("not the list you were given");
      expect(outside()).toBe(before);
      expect(script("remove").code).toBe(0);
      expect(machine()).toBe(before);
      const yes = script(words, "y\n");
      expect(yes.text).toContain("Ready: ssh _bobtalk@");
      expect(yes.text).not.toContain("WRONG");
      expect(yes.code).toBe(0);
      ready = machine();
      expect(administrator()).toBe(administratorBefore);
      const number = asRoot("id -u _bobtalk").text.trim();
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
    "talks: sign-in, question, the next day; the folder of the token is out of Time Machine",
    async () => {
      expect(await talk("at noon?")).toContain("Signed in as agent-a@example.com. Calendars: 1.");
      const grant = `${LIVE}/.bob/host/google/agent-a`;
      expect(asRoot(`tmutil isexcluded ${grant}`).text).toStartWith("[Excluded]");
      // The model may leave the folder after the first `setup`.
      renameSync(join(root, "whole/model.gguf"), join(root, "model.gguf"));
      const again = script(words, "y\n");
      expect([again.code, again.text]).toEqual([0, expect.not.stringContaining("Reading model")]);
      expect(machine()).toBe(ready);
      expect(await talk("and at noon?")).not.toContain("your browser opens");
      // Only the stand-in for the model program writes the questions down.
      const found = asRoot(`grep -rl "at noon" ${LIVE}`).text;
      expect(found).toBe(`${LIVE}/program-asked\n`);
    },
    LIMIT,
  );

  it(
    "keeps apart: the account cannot change its program, and nothing in its home opens a login",
    () => {
      const as = (command: string) => asRoot(`sudo -H -u _bobtalk sh -c "${command}"`);
      const files = `${DIR} ${DIR}/node ${DIR}/bob/bin ${DIR}/bob/bin/bob ${DIR}/llama-server ${DIR}/model.gguf ${DIR}/login ${DIR}/keys`;
      expect(as(`for f in ${files}; do test -w \\$f && echo open \\$f; done; true`).text).toBe("");
      expect(run(["ls", LIVE]).code).not.toBe(0);
      const key = readFileSync(join(root, "keys/planted.pub"), "utf8").trim();
      as(`mkdir -p -m 700 ~/.ssh; echo ${key} > ~/.ssh/authorized_keys; chmod 600 ~/.ssh/authorized_keys;
        for f in .ssh/rc .profile .zshenv .bashrc; do echo touch ~/ran > ~/\\$f; done`);
      expect(run(["ssh", "planted", "id"]).text).toContain("Permission denied");
      // A key is the only thing that sshd offers: no password, no question.
      const keyless = run(["ssh", "-o", "PubkeyAuthentication=no", "talk", "id"]);
      expect(keyless.text).toContain("Permission denied (publickey).");
      expect(run(["ssh", "talk", "id"]).text).toContain(
        "the connection ended before Google's answer",
      );
      expect(asRoot(`ls ${LIVE}/ran`).code).not.toBe(0);
      const forward = ["-o", "ExitOnForwardFailure=yes", "-N", "-R", "0:127.0.0.1:9", "talk"];
      expect(run(["ssh", ...forward]).text).toContain("forwarding failed");
    },
    LIMIT,
  );

  it(
    "checks: says what is wrong, and `setup` puts it right",
    () => {
      const programs = "only root can change the programs";
      const home = "nobody else can open the account's home";
      const login = "a login of the account needs the key";
      const yaml = `${LIVE}/agents/agent-a/bob.yaml`;
      const entry = "macOS lets the account log in with ssh";
      // Without this list everybody may log in, and there is nothing to say.
      const listed = asRoot("dscl . -read /Groups/com.apple.access_ssh").code === 0;
      for (const [change, wrong] of [
        [`chmod g+w ${DIR}/bob`, programs],
        [`chmod g+w ${DIR}`, programs],
        [`chmod +a "everyone allow write" ${DIR}/node`, programs],
        [`chmod +a "everyone allow write" ${DIR}/made`, programs],
        [`chown _bobtalk ${DIR}/model.gguf`, programs],
        [`rm ${DIR}/keys`, programs],
        [`rm ${DIR}/login`, programs],
        // A program that needs a file from a folder where others can put one.
        [`printf "#!/bin/sh\\ncat /Users/.localized" > ${DIR}/node`, "the account starts node"],
        [
          `printf "#!/bin/sh\\ncat /Users/.localized" > ${DIR}/llama-server`,
          "the account starts llama-server",
        ],
        [`chmod 600 ${DIR}/model.gguf`, "the account can read the model"],
        [`mv ${DIR}/bob/bin/bob ${DIR}/bob/bin/bob2`, "bob is complete"],
        [`chmod 755 ${LIVE}`, home],
        [`chmod +a "everyone allow list,search" ${LIVE}`, home],
        [`dscl . -delete /Users/_bobtalk UniqueID`, ""],
        [`dscl . -delete /Users/_bobtalk IsHidden`, "the account is hidden"],
        [`dscl . -create /Users/_bobtalk Password x`, "the account is hidden"],
        [`rm ${RULE}`, login],
        ...(listed
          ? [["dseditgroup -o edit -d _bobtalk -t user com.apple.access_ssh", entry] as const]
          : []),
        [`echo > ${yaml}`, "bob.yaml names this model file"],
        [
          `sudo -u _bobtalk sed -i "" "s/program:/# program:/" ${yaml}`,
          "bob.yaml names this program",
        ],
        [`sudo -u _bobtalk sed -i "" "s/[.]gguf/&2/" ${yaml}`, "bob.yaml names this model file"],
      ]) {
        expect([change, asRoot(change).code]).toEqual([change, 0]);
        const said = script("check");
        expect([change, said.code, said.text]).toEqual([
          ...[change, 1],
          expect.stringContaining(`WRONG  ${wrong}`),
        ]);
        expect(script(words, "y\n")).toMatchObject({ code: 0 });
      }
      // Each line of the rule counts.
      asRoot(`cp ${RULE} ${root}/rule`);
      for (const line of [
        ...["AuthorizedKeysFile", "AuthenticationMethods", "ForceCommand"],
        ...["DisableForwarding", "PermitUserRC"],
      ]) {
        asRoot(`sed /${line}/d ${root}/rule > ${RULE}`);
        expect([line, script("check").text]).toEqual([
          line,
          expect.stringContaining(`WRONG  ${login}`),
        ]);
      }
      expect(script(words, "y\n")).toMatchObject({ code: 0 });
      // A folder above is not the script's: `check` says so. It changes nothing, there or in its own.
      asRoot(`chmod g+w ${dirname(RULE)}; chmod 700 ${DIR}`);
      const loose = machine();
      const above = script("check");
      expect(machine()).toBe(loose);
      asRoot(`chmod g-w ${dirname(RULE)}; chmod 755 ${DIR}`);
      expect([above.code, above.text]).toEqual([1, expect.stringContaining(`WRONG  ${programs}`)]);
      const other = script(words.replace("agent-a", "agent-b"), "y\n");
      expect(other.text).toContain("belongs to agent-a");
      const well = script("check");
      expect([well.code, well.text]).toEqual([
        0,
        expect.stringContaining("\nReady: ssh _bobtalk@"),
      ]);
      expect(well.text).not.toContain("WRONG");
      expect(well.text.includes(`ok     ${entry}`)).toBe(listed);
      expect(machine()).toBe(ready);
    },
    LIMIT,
  );

  it(
    "removes: ends the talk, and stays until Google has taken the access back",
    async () => {
      const open = await openTalk();
      const number = asRoot("id -u _bobtalk").text.trim();
      // What a second sign-in leaves that was killed before its last step: the new token is in the .tmp.
      const grant = `${LIVE}/.bob/host/google/agent-a/policy.json`;
      asRoot(`cp -p ${grant} ${grant}.tmp; touch ${LIVE}/offline`);
      const early = script("remove");
      expect([early.code, early.text]).toEqual([1, expect.stringContaining("the account stays")]);
      expect(await open.ends()).not.toBe(0);
      expect(asRoot("id _bobtalk").code).toBe(0);
      // Then another one is killed. Its token must not take the place of the one before.
      asRoot(`rm ${LIVE}/offline; cp -p ${grant} ${grant}.tmp`);
      const late = script("remove").text;
      // A grant that is revoked already says `revoked` again, but has no token.
      expect(late.match(/^revoked$/gm)).toHaveLength(3);
      expect(late.match(/token in the policy file: revoked at Google$/gm)).toHaveLength(3);
      expect(late).toContain("\nrevoked\nRemoved: ");
      expect(machine()).toBe(before);
      expect(asRoot(`find /private /Users/Shared -xdev -user ${number} 2>/dev/null`).text).toBe("");
    },
    LIMIT,
  );

  it(
    "removes without Google's word only when it is told to",
    () => {
      mkdirSync(join(root, "tar/package/bin"), { recursive: true });
      writeFileSync(join(root, "tar/package/bin/bob"), "");
      run(["tar", "-czf", join(root, "small.tgz"), "-C", join(root, "tar"), "package"]);
      small = folder("small", join(root, "small.tgz"), '[ "$2" != google ]', "exit 0");
      expect(script(small, "y\n")).toMatchObject({ code: 0 });
      // What a sign-in leaves that was killed before its last step. In a folder of root the account
      // cannot move the file aside; in its own the revoke fails.
      const grant = `${LIVE}/.bob/host/google/agent-a`;
      asRoot(`mkdir ${grant}; touch ${grant}/policy.json.tmp`);
      for (const owner of ["root", "_bobtalk"]) {
        asRoot(`chown -R ${owner} ${grant}`);
        const said = script("remove");
        expect([owner, said.code, said.text]).toEqual([
          ...[owner, 1],
          expect.stringContaining("the account stays"),
        ]);
        expect(asRoot("id _bobtalk").code).toBe(0);
      }
      asRoot(`mv ${grant}/policy.json ${grant}/policy.json.tmp; chown root ${grant}`);
      expect(script("remove --without-revoke").text).toContain("myaccount.google.com/connections");
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "stops before the system changes when sshd would follow another rule",
    () => {
      const other = RULE.replace("bob-talk", "00-other");
      asRoot(`printf "Match User _bobtalk\\n  ForceCommand /usr/bin/true\\n" > ${other}`);
      const then = machine();
      const said = script(small, "y\n");
      expect([said.code, said.text]).toEqual([
        1,
        expect.stringContaining("sshd does not take the rule"),
      ]);
      expect(outside()).toBe(then);
      asRoot(`rm ${other}`);
      expect(script("remove").code).toBe(0);
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "leaves alone: an account, a home and a rule that the script has not made",
    () => {
      for (const [make, unmake] of [
        ["dscl . -create /Users/_bobtalk", "dscl . -delete /Users/_bobtalk"],
        [`mkdir ${LIVE}`, `rmdir ${LIVE}`],
        [`echo "# of others" > ${RULE}`, `rm ${RULE}`],
      ] as const) {
        asRoot(make);
        const other = machine();
        expect(script(words, "y\n").text).toContain("is there, but not from this script");
        expect(script("remove").text).toContain("nothing of this script");
        expect(machine()).toBe(other);
        asRoot(unmake);
      }
      // What a run leaves that was cut after its first step.
      asRoot(`mkdir ${DIR}`);
      expect(script("remove").code).toBe(0);
      expect(machine()).toBe(before);
    },
    LIMIT,
  );

  it(
    "is cut anywhere: `setup` makes it whole, and `remove` takes all of it away",
    () => {
      let cuts = 0;
      for (const [action, start] of [
        [small, "remove"],
        ["remove", small],
      ] as const) {
        script(start, "y\n");
        const last = Number(/COMMANDS (\d+)$/m.exec(cutAt(0, action).text)?.[1]);
        expect(last).toBeGreaterThan(20);
        // Every ninth command, and each of the last nine of `remove`: there it forgets what it made.
        const end = action === "remove" ? last - 8 : last;
        for (let n = 4; n <= last; n = Math.min(n + 9, Math.max(n + 1, end))) {
          script(start, "y\n");
          // One or two commands more or less: `remove` waits only when something of the account runs.
          const cut = cutAt(n, action);
          if (cut.text.includes("CUT")) cuts += 1;
          else expect(cut).toMatchObject({ code: 0 });
          if (cuts % 2 === 0) expect(script(small, "y\n")).toMatchObject({ code: 0 });
          expect(script("remove")).toMatchObject({ code: 0 });
          expect(machine()).toBe(before);
        }
      }
      expect(cuts).toBeGreaterThan(20);
      script("remove");
    },
    LIMIT,
  );
});
