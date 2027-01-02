// bob#613: `bob talk --ssh`, on the owner's own computer. The built command runs under node in a
// real terminal. A stand-in on PATH (test/fixtures/talk/remote-ssh.mjs) is `ssh`, `open` and
// `xdg-open`. As ssh it ends a talk with a listed exit code, calls the BUILT runGoogleSignIn with a
// fake Google, or plays another machine; as the browser it fetches the redirect. One test has the
// real ssh and sshd in between.
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Secret } from "../../src/shell/google-broker/keychain.js";
import {
  MAX_CALENDARS,
  readGoogleGrant,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { basePolicy } from "./google-fake-478.js";
import { terminal, until } from "./terminal-613.js";

const AGENT = "agent-a";
const LOGIN = "agent-host";
const ACCOUNT = "agent-a@example.com";
const CLIENT_ID = "client-a.apps.example.com";
const CLIENT_SECRET = "client-secret-a";
const OWN = ACCOUNT;
const SHARE = "team-share@group.calendar.google.com";
const BOB = fileURLToPath(new URL("../../bin/bob", import.meta.url));
const FIXTURE = fileURLToPath(new URL("../fixtures/talk/remote-ssh.mjs", import.meta.url));
const LIMIT = 120_000;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function grantRequest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agent: AGENT,
    account: ACCOUNT,
    operations: [
      "messages.list",
      "threads.list",
      "messages.get",
      "threads.get",
      "events.list",
      "events.get",
    ],
    calendars: [
      { id: OWN, role: "own" },
      { id: SHARE, role: "share" },
    ],
    labels: ["Receipts"],
    fields: ["from", "to", "subject", "date", "body", "summary", "start", "end"],
    limits: { task: {}, daily: { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 } },
    lanModelPins: ["192.168.1.20"],
    ...over,
  };
}

interface Options {
  codes?: number[];
  mode?: string;
  browser?: string;
  days?: number;
  tamper?: string;
  checkPort?: boolean;
  stay?: boolean;
  surviveMs?: number;
  refusedLine?: object;
  lines?: string[];
  delayMs?: number;
  /** The talk asks one question in its terminal and repeats the answer. */
  question?: boolean;
  /** The app that another sign-in keeps while the browser is open here. */
  meanwhile?: string;
  /** The same, but before the other machine names its address. */
  earlier?: string;
  /** What the other machine writes after its last line, and the exit code of its command. */
  after?: string;
  exit?: number;
  /** How long after its last line the command there ends, whatever it is told. */
  lateMs?: number;
  /** How long the other machine waits before its first line, and before its last one. */
  openMs?: number;
  lineMs?: number;
  /** How long the other machine keeps its connection open after its address. */
  holdMs?: number;
  /** The browser makes the folder for the app's id unusable before it passes on the code. */
  spoil?: boolean;
  /** The other machine logs the port that the talk names. */
  hearPort?: boolean;
}

/** What the stand-in logs: its arguments, what the talk has as its terminal, a line of the sign-in. */
interface Entry {
  role: string;
  argv?: string[];
  terminal?: boolean[];
  line?: { open?: string; port?: number };
}

/** A home of its own, an agent's host root, and a PATH whose ssh, open and xdg-open are the stand-in. */
function setUp(options: Options = {}) {
  const root = mkdtempSync(join(tmpdir(), "bob-613-ssh-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const state = join(root, "state");
  const bin = join(root, "bin");
  const host = join(root, "agent");
  for (const dir of [home, state, bin, join(host, "google"), join(host, "sign-ins")]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  writeFileSync(
    join(host, "google", "oauth-client.json"),
    JSON.stringify({ installed: { client_id: CLIENT_ID, client_secret: CLIENT_SECRET } }),
    { mode: 0o600 },
  );
  const grantPath = join(host, "grant-request.json");
  writeFileSync(grantPath, JSON.stringify(grantRequest()));
  for (const role of ["ssh", "open", "xdg-open"]) {
    const path = join(bin, role);
    writeFileSync(path, `#!/bin/sh\nBOB_REMOTE_SSH_ROLE=${role} exec node "${FIXTURE}" "$@"\n`);
    chmodSync(path, 0o755);
  }
  const signIns = join(home, ".bob", "host", "sign-ins", LOGIN);
  const conf = {
    dir: state,
    mode: options.mode ?? "lines",
    browser: options.browser ?? "none",
    hostRoot: host,
    grantPath,
    clientId: CLIENT_ID,
    codes: undefined,
    days: options.days,
    tamper: options.tamper,
    checkPort: options.checkPort,
    stay: options.stay,
    surviveMs: options.surviveMs,
    refusedLine: options.refusedLine,
    lines: options.lines,
    delayMs: options.delayMs,
    question: options.question,
    meanwhile: options.meanwhile && { file: signIns, text: options.meanwhile },
    earlier: options.earlier && { file: signIns, text: options.earlier },
    after: options.after,
    exit: options.exit,
    lateMs: options.lateMs,
    holdMs: options.holdMs,
    openMs: options.openMs,
    lineMs: options.lineMs,
    spoil: options.spoil && dirname(signIns),
    hearPort: options.hearPort,
  };
  writeFileSync(join(state, "codes.json"), JSON.stringify(options.codes ?? [0]));
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: root,
    TERM: "xterm",
    NODE_NO_WARNINGS: "1",
    BOB_REMOTE_SSH_JSON: JSON.stringify(conf),
  };
  const log = (): Entry[] => {
    const path = join(state, "log");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  };
  return {
    root,
    home,
    state,
    host,
    bin,
    env,
    signIns,
    log,
    open: (login = LOGIN) => terminal(cleanups, ["node", BOB, "talk", "--ssh", login], env, root),
  };
}
type Fixture = ReturnType<typeof setUp>;
const sshCalls = (t: Fixture) => t.log().filter(({ role }) => role === "ssh");
const browserCalls = (t: Fixture) => t.log().filter(({ role }) => role.endsWith("open"));
/** The address that the real sign-in asked for. */
const askedFor = (t: Fixture) => t.log().find(({ line }) => line?.open !== undefined)?.line?.open;
/** The files that keep the app of a login, and what a sign-in left beside them. */
const keptFiles = (t: Fixture) => readdirSync(join(t.home, ".bob", "host", "sign-ins"));
const MODULE = fileURLToPath(
  new URL("../../dist/shell/google-broker/remote-talk.js", import.meta.url),
);
/** A program that calls the built `talkOverSsh` itself: the command ends with process.exit at once. */
function driver(t: Fixture, name: string, limitMs?: number): string {
  const path = join(t.root, name);
  const limit = limitMs === undefined ? "" : `, signInLimitMs: ${limitMs}`;
  writeFileSync(
    path,
    `import { talkOverSsh } from ${JSON.stringify(MODULE)};\nprocess.exitCode = await talkOverSsh({ login: ${JSON.stringify(LOGIN)}, hostRoot: ${JSON.stringify(t.host)}${limit} });\n`,
  );
  return path;
}
const SSH_ARGS = [
  "-a",
  "-x",
  "-o",
  "ClearAllForwardings=yes",
  "-o",
  "ControlPath=none",
  "-o",
  "ServerAliveInterval=15",
  "-o",
  "ServerAliveCountMax=3",
  "--",
];
const TALK_ARGS = ["-t", "-e", "none", ...SSH_ARGS, LOGIN];

function reach(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
  });
}

describe("bob talk --ssh: the talk and its exit code (bob#613)", () => {
  for (const code of [0, 1, 255]) {
    it(
      `straight: ssh ends the talk with ${code}, and nothing else runs`,
      async () => {
        const t = setUp({ codes: [code], question: true });
        const talk = t.open();
        await talk.shows("question? ");
        talk.type("what is on?\r");
        expect(await talk.ends()).toBe(code);
        expect(talk.screen()).toContain("heard: what is on?");
        expect(t.log().filter(({ role }) => role === "talk")).toEqual([
          { role: "talk", terminal: [true, true, true] },
        ]);
        expect(sshCalls(t)).toEqual([{ role: "ssh", argv: TALK_ARGS }]);
        expect(browserCalls(t)).toEqual([]);
      },
      LIMIT,
    );
  }
});

describe("bob talk --ssh: the sign-in (bob#613)", () => {
  it(
    "signs-in: talk, sign-in, talk; the token stays with the agent and the client id here",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "signin",
        browser: "foreign",
        days: 7,
        checkPort: true,
      });
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      const foreign = readFileSync(join(t.state, "foreign"), "utf8").trim().split("\n");
      expect(foreign).toHaveLength(8);
      for (const line of foreign) expect(line.endsWith(" 404")).toBe(true);
      const screen = talk.screen();
      expect(screen).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      expect(screen).toContain("Google ends this access in 7 days.");
      // The stand-in for one of the two programs that open a page.
      const opener = process.platform === "darwin" ? "open" : "xdg-open";
      expect(browserCalls(t).map(({ role }) => role)).toEqual([opener]);
      expect(readFileSync(join(t.state, "port-after"), "utf8")).toBe("closed");
      const calls = sshCalls(t).map(({ argv }) => argv);
      expect(calls).toEqual([TALK_ARGS, ["-T", ...SSH_ARGS, LOGIN], TALK_ARGS]);
      expect(browserCalls(t).map(({ argv }) => argv)).toEqual([[String(askedFor(t))]]);
      const grant = readGoogleGrant(t.host, AGENT);
      expect(grant?.refreshToken instanceof Secret ? grant.refreshToken.reveal() : undefined).toBe(
        "1//remote-refresh",
      );
      expect(readFileSync(t.signIns, "utf8")).toBe(CLIENT_ID);
      expect(keptFiles(t)).toEqual([LOGIN]);
    },
    LIMIT,
  );

  for (const [platform, opener] of [
    ["darwin", "open"],
    ["linux", "xdg-open"],
  ] as const) {
    it(
      `opener: on ${platform} the program is ${opener}`,
      async () => {
        const refusedLine = { done: true, account: ACCOUNT, calendars: 2 };
        const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
        const as = `Object.defineProperty(process,'platform',{value:'${platform}'})`;
        t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(as)}`;
        expect(await t.open().ends()).toBe(0);
        expect(browserCalls(t).map(({ role }) => role)).toEqual([opener]);
      },
      LIMIT,
    );
  }

  const tampered = [
    "site",
    "http",
    "page",
    "scope",
    "redirect",
    "extra",
    "empty-state",
    "loose-state",
    "loose-challenge",
    "short-challenge",
    "no-app",
    "app-of-two-lines",
    "text-as-account",
    "no-hint",
    "capitals",
    "number",
  ];
  for (const tamper of tampered) {
    it(
      `other-page: an address with ${tamper} opens nothing`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "cut-before", tamper, browser: "ok" });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain("Not signed in: the other machine asked for another page");
        expect(sshCalls(t).map(({ argv }) => argv)).toEqual([
          TALK_ARGS,
          ["-T", ...SSH_ARGS, LOGIN],
        ]);
        expect(browserCalls(t)).toEqual([]);
        expect(existsSync(t.signIns)).toBe(false);
      },
      LIMIT,
    );
  }

  it(
    "other-app: a client id that is not the one last time opens nothing, and names the file",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      mkdirSync(join(t.home, ".bob", "host", "sign-ins"), { recursive: true });
      writeFileSync(t.signIns, "another-client.apps.example.com");
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("another app at Google");
      expect(talk.screen()).toContain(t.signIns);
      expect(browserCalls(t)).toEqual([]);
    },
    LIMIT,
  );

  it(
    "other-app: another first sign-in that ends before the address comes decides, too",
    async () => {
      const earlier = "another-client.apps.example.com";
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok", earlier });
      mkdirSync(join(t.home, ".bob", "host", "sign-ins"), { recursive: true });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("another app at Google");
      expect(browserCalls(t)).toEqual([]);
      expect(readFileSync(t.signIns, "utf8")).toBe(earlier);
      expect(existsSync(join(t.host, "google", AGENT, "policy.json"))).toBe(false);
    },
    LIMIT,
  );

  it(
    "other-app: the same client id goes on",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      mkdirSync(join(t.home, ".bob", "host", "sign-ins"), { recursive: true });
      writeFileSync(t.signIns, CLIENT_ID);
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain("Signed in as");
      // Google named no end of the access.
      expect(talk.screen()).not.toContain("Google ends this access");
    },
    LIMIT,
  );

  it(
    "kept-app: a file that a killed sign-in left with the same process id stays as it is",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      const folder = join(t.home, ".bob", "host", "sign-ins");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "other-login"), "another-client.apps.example.com");
      // The shell's process id becomes the one of bob.
      const run = `ln "${folder}/other-login" "${folder}/.$$"; exec node "${BOB}" talk --ssh ${LOGIN}`;
      const talk = terminal(cleanups, ["sh", "-c", run], t.env, t.root);
      expect(await talk.ends()).toBe(0);
      expect(readFileSync(join(folder, "other-login"), "utf8")).toBe(
        "another-client.apps.example.com",
      );
      expect(readFileSync(t.signIns, "utf8")).toBe(CLIENT_ID);
      expect(keptFiles(t).filter((name) => name.startsWith("."))).toHaveLength(1);
    },
    LIMIT,
  );

  const blocked: Array<[string, (t: Fixture) => void]> = [
    ["a link to itself", (t) => symlinkSync(t.signIns, t.signIns)],
    ["a link to nowhere", (t) => symlinkSync(join(t.root, "nowhere"), t.signIns)],
    ["a folder", (t) => mkdirSync(t.signIns)],
    ["two lines", (t) => writeFileSync(t.signIns, `${CLIENT_ID}\n${CLIENT_ID}`)],
    ["empty", (t) => writeFileSync(t.signIns, "")],
  ];
  for (const [what, block] of blocked) {
    it(
      `kept-app: when its file is ${what}, nothing is asked at Google and no page opens`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
        mkdirSync(join(t.home, ".bob", "host", "sign-ins"), { recursive: true });
        block(t);
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain(`Not signed in: ${t.signIns} cannot be used`);
        expect(sshCalls(t)).toHaveLength(1);
        expect(browserCalls(t)).toEqual([]);
      },
      LIMIT,
    );
  }

  const folders: Array<[string, (folder: string) => void]> = [
    ["is a file", (folder) => writeFileSync(folder, "")],
    ["takes no new file", (folder) => mkdirSync(folder, { mode: 0o500 })],
  ];
  for (const [what, block] of folders) {
    // The root account may write everywhere.
    it.skipIf(what === "takes no new file" && process.getuid?.() === 0)(
      `kept-app: when its folder ${what}, nothing is asked at Google and no page opens`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
        mkdirSync(join(t.home, ".bob", "host"), { recursive: true });
        block(join(t.home, ".bob", "host", "sign-ins"));
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain(`Not signed in: ${t.signIns} cannot be used`);
        expect(sshCalls(t)).toHaveLength(1);
        expect(browserCalls(t)).toEqual([]);
      },
      LIMIT,
    );
  }

  for (const [what, meanwhile, code] of [
    ["another app stays, and the command ends with 1", "another-client.apps.example.com", 1],
    ["the same app is no difference", CLIENT_ID, 0],
  ] as const) {
    it(
      `kept-app: one that another first sign-in keeps meanwhile: ${what}`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok", meanwhile });
        const talk = t.open();
        expect(await talk.ends()).toBe(code);
        expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
        expect(talk.screen().includes("Another sign-in kept another app")).toBe(code === 1);
        expect(readFileSync(t.signIns, "utf8")).toBe(meanwhile);
        expect(keptFiles(t)).toEqual([LOGIN]);
      },
      LIMIT,
    );
  }

  it(
    "kept-app: a folder that becomes unusable while the page is open: the sign-in is there, its app is not kept, and no talk opens",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok", spoil: true });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      expect(talk.screen()).toContain(`The app at Google could not be kept in ${t.signIns}: `);
      expect(readGoogleGrant(t.host, AGENT)?.policy.status).toBe("active");
      expect(sshCalls(t)).toHaveLength(2);
      expect(readFileSync(dirname(t.signIns), "utf8")).toBe("");
      expect(readdirSync(dirname(dirname(t.signIns)))).toEqual(["sign-ins"]);
    },
    LIMIT,
  );

  for (const [what, policy, token, said] of [
    [
      "with its tokens in the keychain",
      {},
      undefined,
      "the agent's Google grant uses keychain storage",
    ],
    [
      "with an unfinished revoke",
      { status: "revoking" },
      "1//old",
      "the agent's Google grant is revoking",
    ],
  ] as const) {
    it(
      `refused: a grant ${what} is refused before a page opens`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
        writeGooglePolicy(t.host, basePolicy(policy), token && new Secret(token));
        const before = readFileSync(join(t.host, "google", AGENT, "policy.json"), "utf8");
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain(`Not signed in: ${said}`);
        expect(browserCalls(t)).toEqual([]);
        expect(existsSync(t.signIns)).toBe(false);
        expect(readFileSync(join(t.host, "google", AGENT, "policy.json"), "utf8")).toBe(before);
      },
      LIMIT,
    );
  }

  for (const [what, mode, browser] of [
    ["before Google's answer", "cut-before", "none"],
    ["after a no at Google", "refused-line", "deny"],
  ] as const) {
    it(
      `no-code: a machine that says "done" ${what} is not believed`,
      async () => {
        const refusedLine = { done: true, account: ACCOUNT, calendars: 2 };
        const t = setUp({ codes: [77, 0], mode, browser, refusedLine });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).not.toContain("Signed in as");
        expect(talk.screen()).toContain("without a code from Google, so there is no new sign-in");
        expect(sshCalls(t)).toHaveLength(2);
        expect(existsSync(t.signIns)).toBe(false);
      },
      LIMIT,
    );
  }

  const DONE = { done: true, account: ACCOUNT, calendars: 2 };
  const UNCONFIRMED = JSON.stringify({ unconfirmed: "the disk did not confirm it", now: "x" });
  for (const [what, mode, refusedLine, more] of [
    ["to which the code could not be written", "deaf", DONE],
    ["that names no account", "refused-line", { done: true, calendars: 2 }],
    ["that names another account", "refused-line", { ...DONE, account: "other-a@example.com" }],
    ["that names no calendars", "refused-line", { done: true, account: ACCOUNT }],
    ["whose number of days is a text", "refused-line", { ...DONE, days: "7" }],
    ["that ends with another line", "refused-line", { now: "policy on disk: active" }],
    ["that is not done", "refused-line", { ...DONE, done: false }],
    ["that says more", "refused-line", DONE, { after: `${UNCONFIRMED}\n` }],
    ["that says more after an empty line", "refused-line", DONE, { after: `\n${UNCONFIRMED}\n` }],
    ["that says more, cut off", "refused-line", DONE, { after: UNCONFIRMED.slice(0, 9) }],
    ["that says more than a line can hold", "refused-line", DONE, { after: "x".repeat(9000) }],
    ["whose command ends with 1", "refused-line", DONE, { exit: 1 }],
    ["whose command does not end", "refused-line", DONE, { stay: true }],
    ["whose command ends with 0 after five seconds", "refused-line", DONE, { lateMs: 5_500 }],
  ] as ReadonlyArray<readonly [string, string, object, Options?]>) {
    it(
      `not-done: a machine ${what} has not confirmed the sign-in`,
      async () => {
        const t = setUp({ codes: [77, 0], mode, browser: "ok", refusedLine, ...more });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).not.toContain("Signed in as");
        expect(talk.screen()).toContain(
          mode === "deaf" ? "without a code from Google" : "may have worked all the same",
        );
        expect(sshCalls(t)).toHaveLength(2);
        expect(existsSync(t.signIns)).toBe(false);
      },
      LIMIT,
    );
  }

  for (const [what, refusedLine] of [
    ["-1 calendars", { ...DONE, calendars: -1 }],
    ["one calendar more than a policy can have", { ...DONE, calendars: MAX_CALENDARS + 1 }],
    ["1.5 calendars", { ...DONE, calendars: 1.5 }],
    ["a text for calendars", { ...DONE, calendars: "2" }],
    ["-1 days", { ...DONE, days: -1 }],
  ] as ReadonlyArray<readonly [string, object]>) {
    it(
      `not-done: a machine with ${what} has not confirmed the sign-in`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).not.toContain("Signed in as");
        expect(talk.screen()).toContain("may have worked all the same");
        expect(existsSync(t.signIns)).toBe(false);
      },
      LIMIT,
    );
  }

  it(
    "done: the most calendars a policy can have is confirmed",
    async () => {
      const refusedLine = { ...DONE, calendars: MAX_CALENDARS };
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: ${MAX_CALENDARS}.`);
    },
    LIMIT,
  );

  it(
    "done: no calendar and no day is confirmed",
    async () => {
      const refusedLine = { ...DONE, calendars: 0, days: 0 };
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 0.`);
    },
    LIMIT,
  );

  it(
    "not-done: a command that ends too late is not believed when the timer here is late as well",
    async () => {
      const refusedLine = { done: true, account: ACCOUNT, calendars: 2 };
      const more = { browser: "ok", refusedLine, lateMs: 5_500 };
      const t = setUp({ codes: [77, 0], mode: "refused-line", ...more });
      // bob's own program stands still from 4.7 to 6.2 seconds after the last line.
      const still = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500)";
      const busy = `const real = globalThis.setTimeout;
        globalThis.setTimeout = (run, ms, ...rest) => {
          if (ms === 5000) real(() => ${still}, 4700);
          return real(run, ms, ...rest);
        };`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(busy)}`;
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).not.toContain("Signed in as");
      expect(talk.screen()).toContain("may have worked all the same");
      expect(sshCalls(t)).toHaveLength(2);
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  it(
    "unconfirmed: a sign-in that the other machine's disk did not confirm is shown as that",
    async () => {
      const refusedLine = { unconfirmed: "the new sign-in is in place, but", now: "x" };
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(
        "Not confirmed: the new sign-in is in place, but. Run the same command again.",
      );
      expect(sshCalls(t)).toHaveLength(2);
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  for (const [what, reason] of [
    ["an object with no usable toString", { toString: 1 }],
    ["a number", 42],
    ["a list", ["hello"]],
  ] as const) {
    it(
      `plain: ${what} in refused is one fixed line`,
      async () => {
        const refusedLine = { refused: reason };
        const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain("Not signed in: (no readable reason)");
      },
      LIMIT,
    );

    it(
      `plain: ${what} in unconfirmed is one fixed line`,
      async () => {
        const refusedLine = { unconfirmed: reason };
        const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine });
        const talk = t.open();
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain(
          "Not confirmed: (no readable reason). Run the same command again.",
        );
      },
      LIMIT,
    );
  }

  it(
    "plain: the JSON escapes of the two line breaks of Unicode in a reason are blanks",
    async () => {
      const lines = [String.raw`{"refused":"one\u2028two\u2029three"}`];
      const t = setUp({ codes: [77, 0], mode: "lines", lines });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("Not signed in: one two three");
    },
    LIMIT,
  );

  it(
    "refused: denied at Google is one line, no retry, and no file",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "deny" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(
        "Not signed in: the other program reported an error of the consent at Google",
      );
      expect(sshCalls(t)).toHaveLength(2);
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  it(
    "refused: a line break and a colour code of the other machine are shown as one plain line",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "refused-line",
        browser: "ok",
        refusedLine: { refused: `first\nsecond\u001B[31mred\u001B[0m${"x".repeat(980)}` },
      });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      const screen = talk.screen();
      // One thousand characters of it, and no more.
      const shown = /Not signed in: ([^\r\n]*)/.exec(screen)?.[1] ?? "";
      expect(shown).toBe(`first second [31mred [0m${"x".repeat(976)}`);
      expect(screen).toContain("Not signed in: first second");
      expect(screen).not.toContain("\u001B[31m");
      const lines = screen.split(/\r?\n/).filter((line) => line.includes("Not signed in"));
      expect(lines).toHaveLength(1);
    },
    LIMIT,
  );

  it(
    "no-bob: a line that is no JSON names the login, and the ssh is gone",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "lines",
        lines: ["hello"],
        stay: true,
        surviveMs: 2000,
      });
      // In a shell that goes on: the end of a terminal's first program would end the ssh, too.
      const run = `node "${BOB}" talk --ssh ${LOGIN}; echo "ended with $?"; exec sleep 60`;
      const talk = terminal(cleanups, ["sh", "-c", run], t.env, t.root);
      await talk.shows("ended with 1");
      expect(talk.screen()).toContain(`the login ${LOGIN} did not start bob's sign-in`);
      await Bun.sleep(2500);
      expect(existsSync(join(t.state, "survived"))).toBe(false);
    },
    LIMIT,
  );

  it(
    "cut: a connection that ends before the code is no new sign-in",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "cut-before", browser: "none" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("without a code from Google, so there is no new sign-in");
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  it(
    "cut: a connection that ends after the code may have worked all the same",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "cut-after", browser: "ok" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("may have worked all the same");
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  it(
    "ctrl-c: while the browser is open the command ends by the signal, the port closes, no grant",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "delay", delayMs: 60_000 });
      const talk = t.open();
      await until(
        () => existsSync(join(t.state, "port")),
        () => talk.screen(),
      );
      talk.type("\u0003");
      expect(await talk.ends()).toBe("SIGINT");
      const port = Number(readFileSync(join(t.state, "port"), "utf8"));
      expect(await reach(port)).toBe(false);
      expect(existsSync(join(t.host, "google", AGENT, "policy.json"))).toBe(false);
    },
    LIMIT,
  );

  it(
    "browser: an error after the sign-in has its answer prints nothing into the talk",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "refused-line",
        browser: "late-error",
        refusedLine: DONE,
        lateMs: 1000,
      });
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain("Signed in as");
      expect(talk.screen()).not.toContain("The browser program did not start");
    },
    LIMIT,
  );

  it(
    "browser: one that ends with 1 while the sign-in waits still says so",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "refused-line",
        browser: "exit1",
        refusedLine: DONE,
      });
      const talk = t.open();
      await until(
        () => talk.screen().includes("The browser program did not start or ended with an error."),
        () => talk.screen(),
      );
      expect(talk.screen()).toContain("on this computer:\r\n");
      talk.type("\u0003");
      expect(await talk.ends()).toBe("SIGINT");
    },
    LIMIT,
  );

  it(
    "browser: a refusal read before the missing program's error leaves no stack trace",
    async () => {
      const t = setUp({
        codes: [77],
        mode: "open-refused",
        refusedLine: { refused: "the other machine has no such login" },
      });
      // Only the stand-in ssh and node: a search that goes on would find the real browser program.
      for (const opener of ["open", "xdg-open"]) rmSync(join(t.bin, opener));
      symlinkSync(Bun.which("node") ?? "", join(t.bin, "node"));
      t.env.PATH = t.bin;
      const talk = terminal(cleanups, ["node", driver(t, "driver-browser.mjs")], t.env, t.root);
      expect(await talk.ends()).toBe(1);
      const screen = talk.screen();
      expect(screen).toContain("Not signed in: the other machine has no such login");
      expect(screen).not.toContain("node:events");
      expect(screen).not.toContain("ENOENT");
    },
    LIMIT,
  );

  for (const [what, browser] of [
    ["cannot start", "ok"],
    ["ends with 1", "exit1"],
  ] as const) {
    it(
      `no-browser: when the browser program ${what}, the address is shown once, and opening it by hand signs in`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "signin", browser });
        const byHand = {
          ...t.env,
          BOB_REMOTE_SSH_ROLE: "open",
          BOB_REMOTE_SSH_JSON: JSON.stringify({
            ...JSON.parse(t.env.BOB_REMOTE_SSH_JSON),
            browser: "ok",
          }),
        };
        if (browser === "ok") {
          // Only the stand-in ssh and node: a search that goes on would find the real browser program.
          for (const opener of ["open", "xdg-open"]) rmSync(join(t.bin, opener));
          symlinkSync(Bun.which("node") ?? "", join(t.bin, "node"));
          t.env.PATH = t.bin;
        }
        const talk = t.open();
        await until(
          () => talk.screen().includes(`on this computer:\r\n${askedFor(t)}\r\n`),
          () => talk.screen(),
        );
        expect(browserCalls(t)).toHaveLength(browser === "ok" ? 0 : 1);
        const opened = spawnSync("node", [FIXTURE, String(askedFor(t))], {
          env: byHand,
          timeout: 20_000,
        });
        expect(opened.status).toBe(0);
        expect(await talk.ends()).toBe(0);
        const screen = talk.screen();
        expect(
          screen.split("The browser program did not start or ended with an error."),
        ).toHaveLength(2);
        expect(screen.split(String(askedFor(t)))).toHaveLength(2);
        expect(screen).toContain("Signed in as");
      },
      LIMIT,
    );
  }

  it(
    "kept-app: a file that disappears between linking and reading it again is named as gone",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      const hook = `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const link = fs.linkSync;
fs.linkSync = (from, to) => { link(from, to); fs.rmSync(to, { force: true }); };
syncBuiltinESMExports();`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(hook)}`;
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      expect(talk.screen()).toContain(
        `Nothing is kept in ${t.signIns} any more. Run the same command again.`,
      );
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

  it(
    "limit: a login that connects and never writes ends with one line after the limit",
    async () => {
      const t = setUp({
        codes: [77],
        mode: "lines",
        lines: [],
        stay: true,
        surviveMs: 2000,
        hearPort: true,
      });
      const module = fileURLToPath(
        new URL("../../dist/shell/google-broker/remote-talk.js", import.meta.url),
      );
      const driver = join(t.root, "driver-limit.mjs");
      writeFileSync(
        driver,
        `import { talkOverSsh } from ${JSON.stringify(module)};\nprocess.exitCode = await talkOverSsh({ login: ${JSON.stringify(LOGIN)}, hostRoot: ${JSON.stringify(t.host)}, signInLimitMs: 800 });\n`,
      );
      const talk = terminal(cleanups, ["node", driver], t.env, t.root);
      expect(await talk.ends()).toBe(1);
      expect(
        talk
          .screen()
          .trim()
          .split(/[\r\n]+/),
      ).toEqual([
        "Not signed in: the sign-in was not finished within ten minutes. Run the same command again.",
      ]);
      const port = Number(t.log().find(({ role }) => role === "port")?.line?.port);
      expect(await reach(port)).toBe(false);
      // The stand-in would write this two seconds after it read the line with the port.
      await Bun.sleep(1500);
      expect(existsSync(join(t.state, "survived"))).toBe(false);
    },
    LIMIT,
  );

  for (const [what, browser, sent] of [
    ["the wait for Google's answer", "none", false],
    ["the wait for the last line", "ok", true],
    ["the wait for the last line after a refusal at Google", "deny", false],
  ] as const) {
    it(
      `limit: ${what} is given up after the limit, and what it says is true then`,
      async () => {
        const t = setUp({
          codes: [77],
          mode: "open-hold",
          browser,
          holdMs: 5_000,
          hearPort: true,
        });
        const talk = terminal(cleanups, ["node", driver(t, "driver-wait.mjs", 800)], t.env, t.root);
        expect(await talk.ends()).toBe(1);
        const screen = talk.screen();
        expect(screen).toContain("Not signed in: the sign-in was not finished within ten minutes.");
        expect(
          screen.includes("Google's code was already sent, so it may have worked all the same"),
        ).toBe(sent);
        // bob did not wait until the other machine ended the connection.
        expect(t.log().some(({ role }) => role === "held")).toBe(false);
        const port = Number(t.log().find(({ role }) => role === "port")?.line?.port);
        expect(await reach(port)).toBe(false);
      },
      LIMIT,
    );
  }

  for (const [what, said, slow] of [
    [
      "reading the kept app again",
      false,
      // The second time that bob reads the file, it stands still for 2.5 seconds.
      `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = fs.readFileSync;
let times = 0;
fs.readFileSync = (path, ...rest) => {
  if (String(path).includes("/sign-ins/") && ++times === 2)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
  return real(path, ...rest);
};
syncBuiltinESMExports();`,
    ],
    [
      "a terminal that took bob's line late",
      true,
      `const real = process.stdout.write.bind(process.stdout);
process.stdout.write = (text, ...rest) => {
  if (String(text).includes("bob tries to open"))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);
  return real(text, ...rest);
};`,
    ],
  ] as const) {
    it(
      `limit: no page opens after the limit, also when the time passed in ${what}`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine: DONE });
        t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(slow)}`;
        const path = driver(t, "driver-read.mjs", 2_000);
        const talk = terminal(cleanups, ["node", path], t.env, t.root);
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain("was not finished within ten minutes. Run the same");
        expect(talk.screen().includes("bob tries to open your browser")).toBe(said);
        expect(browserCalls(t)).toEqual([]);
      },
      LIMIT,
    );
  }

  for (const [what, limitMs, waits, lastLine, preload] of [
    [
      "two waits that are shorter, but together longer, than the limit",
      ...([3_000, [2_000, 2_000], false, ""] as const),
    ],
    [
      "a last line that comes after the limit, while the timer here is late as well",
      4_000,
      [0, 4_200],
      true,
      // bob's own program stands still from 3.5 to 5.5 seconds after the start.
      `const real = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => {
  if (ms === 4000) real(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000), 3500);
  return real(run, ms, ...rest);
};`,
    ],
  ] as const) {
    it(
      `limit: ${what}: no sign-in, and nothing is kept`,
      async () => {
        const [openMs, lineMs] = waits;
        const more = { browser: "ok", refusedLine: DONE, openMs, lineMs };
        const t = setUp({ codes: [77, 0], mode: "refused-line", ...more });
        if (preload)
          t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(preload)}`;
        const path = driver(t, "driver-clock.mjs", limitMs);
        const talk = terminal(cleanups, ["node", path], t.env, t.root);
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).toContain("was not finished within ten minutes. Google's code was");
        expect(talk.screen()).not.toContain("Signed in as");
        expect(sshCalls(t)).toHaveLength(2);
        // Whether the other machine came to its last line before bob gave up.
        expect(t.log().some(({ role }) => role === "last-line")).toBe(lastLine);
        expect(existsSync(join(t.host, "sign-ins", LOGIN))).toBe(false);
      },
      LIMIT,
    );
  }

  it(
    "limit: the time begins before ssh starts",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine: DONE });
      // bob's own program stands still for 1.4 seconds while it gets ready for the connection. The
      // timer runs late as well, so that the clock has to decide.
      const slow = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawn;
const later = globalThis.setTimeout;
let timer = "no timer";
globalThis.setTimeout = (work, ms, ...rest) => {
  if (ms === 900) timer = "the timer";
  return later(work, ms === 900 ? 6000 : ms, ...rest);
};
childProcess.spawn = (command, args, ...rest) => {
  const child = real(command, args, ...rest);
  if (command === "ssh" && args.includes("-T")) {
    console.log("before ssh: " + timer);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1400);
  }
  return child;
};
syncBuiltinESMExports();`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(slow)}`;
      const talk = terminal(cleanups, ["node", driver(t, "driver-start.mjs", 900)], t.env, t.root);
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("before ssh: the timer");
      expect(talk.screen()).toContain("was not finished within ten minutes. Run the same");
      expect(talk.screen()).not.toContain("Signed in as");
      expect(browserCalls(t)).toEqual([]);
      expect(sshCalls(t)).toHaveLength(2);
      expect(existsSync(join(t.host, "sign-ins", LOGIN))).toBe(false);
    },
    LIMIT,
  );

  it(
    "when ssh cannot even be started, nothing stays open and no limit ends later",
    async () => {
      const t = setUp({ codes: [77, 0] });
      const broken = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawn;
childProcess.spawn = (command, args, ...rest) => {
  if (command === "ssh" && args.includes("-T")) throw new Error("no more processes");
  return real(command, args, ...rest);
};
syncBuiltinESMExports();`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(broken)}`;
      const path = driver(t, "driver-broken.mjs", 900);
      const caught = `.catch((err) => console.log("caught: " + err.message));`;
      writeFileSync(path, readFileSync(path, "utf8").replace(/;\n$/, caught));
      const talk = terminal(cleanups, ["node", path], t.env, t.root);
      // The program ends by itself: the address on this machine is closed, the timer is gone.
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain("caught: no more processes");
      expect(talk.screen()).not.toContain("TooLong");
    },
    LIMIT,
  );

  /** A hook for node: what the callback of bob's second line to ssh (Google's code) is. */
  const secondWrite = (took: string): string => {
    const preload = `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const real = childProcess.spawn;
childProcess.spawn = (command, ...rest) => {
  const child = real(command, ...rest);
  if (command === "ssh") {
    const write = child.stdin.write.bind(child.stdin);
    let lines = 0;
    child.stdin.write = (line, done) => write(line, ++lines === 2 ? ${took} : done);
  }
  return child;
};
syncBuiltinESMExports();`;
    return `--import=data:text/javascript,${encodeURIComponent(preload)}`;
  };

  it(
    "done: the last line may come before bob learns that ssh took Google's code",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine: DONE });
      t.env.NODE_OPTIONS = secondWrite("(err) => setTimeout(() => done(err), 1500)");
      const path = driver(t, "driver-early.mjs", 20_000);
      const talk = terminal(cleanups, ["node", path], t.env, t.root);
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      expect(existsSync(join(t.host, "sign-ins", LOGIN))).toBe(true);
    },
    LIMIT,
  );

  for (const [what, took, sent] of [
    ["ssh never says that it took Google's code", "() => {}", false],
    [
      "ssh took Google's code, and bob learns it after the limit",
      "() => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000); done(); }",
      true,
    ],
  ] as const) {
    it(
      `limit: ${what}: given up after the limit, and what it says is true then`,
      async () => {
        const t = setUp({ codes: [77, 0], mode: "open-hold", browser: "ok", hearPort: true });
        t.env.NODE_OPTIONS = secondWrite(took);
        const path = driver(t, "driver-write.mjs", 2_500);
        const talk = terminal(cleanups, ["node", path], t.env, t.root);
        expect(await talk.ends()).toBe(1);
        const screen = talk.screen();
        expect(screen).toContain("Not signed in: the sign-in was not finished within ten minutes.");
        expect(screen.includes("Google's code was already sent")).toBe(sent);
        const port = Number(t.log().find(({ role }) => role === "port")?.line?.port);
        expect(await reach(port)).toBe(false);
      },
      LIMIT,
    );
  }

  it(
    "limit: the command itself sets a limit of ten minutes on a sign-in",
    async () => {
      const t = setUp({
        codes: [77],
        mode: "lines",
        lines: [],
        stay: true,
        surviveMs: 2000,
        hearPort: true,
      });
      // The hook shortens the timer of ten minutes, and no other, and says so.
      const sooner = `const real = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => {
  if (ms === 600000) console.log("a timer of ten minutes");
  return real(run, ms === 600000 ? 500 : ms, ...rest);
};`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(sooner)}`;
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(
        "Not signed in: the sign-in was not finished within ten minutes. Run the same command again.",
      );
      expect(talk.screen()).toContain("a timer of ten minutes");
      const port = Number(t.log().find(({ role }) => role === "port")?.line?.port);
      expect(await reach(port)).toBe(false);
    },
    LIMIT,
  );

  it(
    "limit: a sign-in whose code was taken and confirmed in time is not given up while the command there ends, within its five seconds",
    async () => {
      const t = setUp({
        codes: [77, 0],
        mode: "refused-line",
        browser: "ok",
        refusedLine: DONE,
        lateMs: 1_500,
      });
      const says = `const real = globalThis.setTimeout;
globalThis.setTimeout = (run, ms, ...rest) => {
  if (ms === 5000) console.log("a timer of five seconds");
  return real(run, ms, ...rest);
};`;
      t.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(says)}`;
      const talk = terminal(cleanups, ["node", driver(t, "driver-over.mjs", 900)], t.env, t.root);
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain("a timer of five seconds");
      expect(talk.screen()).toContain(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      expect(existsSync(join(t.host, "sign-ins", LOGIN))).toBe(true);
    },
    LIMIT,
  );

  it(
    "limit: a sign-in in time ends without waiting for the limit",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "refused-line", browser: "ok", refusedLine: DONE });
      const module = fileURLToPath(
        new URL("../../dist/shell/google-broker/remote-talk.js", import.meta.url),
      );
      const driver = join(t.root, "driver-time.mjs");
      writeFileSync(
        driver,
        `import { talkOverSsh } from ${JSON.stringify(module)};\nprocess.exitCode = await talkOverSsh({ login: ${JSON.stringify(LOGIN)}, hostRoot: ${JSON.stringify(t.host)}, signInLimitMs: 60000 });\n`,
      );
      const talk = terminal(cleanups, ["node", driver], t.env, t.root);
      const started = Date.now();
      expect(await talk.ends()).toBe(0);
      expect(Date.now() - started).toBeLessThan(20_000);
    },
    LIMIT,
  );

  it(
    "once: a talk that ends with 77 again after the sign-in ends with 1, and never signs in twice",
    async () => {
      const t = setUp({ codes: [77, 77], mode: "signin", browser: "ok" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("The sign-in worked, but the talk asks for another one.");
      expect(sshCalls(t)).toHaveLength(3);
    },
    LIMIT,
  );
});

describe("bob talk --ssh: the real ssh (bob#613)", () => {
  it("options: ssh reads them as meant, over a configuration that says the opposite", () => {
    const root = mkdtempSync(join(tmpdir(), "bob-613-conf-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const conf = join(root, "config");
    const opposite = [
      ...["ForwardAgent yes", "ForwardX11 yes", "LocalForward 9 localhost:9"],
      ...["RemoteForward 9 localhost:9", "ControlPath /tmp/bob-%C", "EscapeChar ~"],
    ];
    writeFileSync(conf, `Host ${LOGIN}\n${opposite.join("\n")}\n`);
    const read = (argv: string[]) => {
      const run = spawnSync("/usr/bin/ssh", ["-F", conf, "-G", ...argv], { encoding: "utf8" });
      expect(run.status, run.stderr).toBe(0);
      return run.stdout.split("\n");
    };
    const both = [
      ...["forwardagent no", "forwardx11 no", "clearallforwardings yes"],
      ...["serveraliveinterval 15", "serveralivecountmax 3"],
    ];
    const talk = read(TALK_ARGS);
    const signIn = read(["-T", ...SSH_ARGS, LOGIN]);
    for (const line of both) {
      expect(talk).toContain(line);
      expect(signIn).toContain(line);
    }
    expect(talk).toContain("escapechar none");
    expect(talk).toContain("requesttty true");
    expect(signIn).toContain("requesttty false");
    const shared = /^(localforward|remoteforward|controlpath) /;
    expect([...talk, ...signIn].filter((line) => shared.test(line))).toEqual([]);
  });

  // A login of the person who runs the test, over a pipe: no port is opened. Apple's sshd needs root.
  it.skipIf(process.platform === "darwin")(
    "session: the script of docs/private-answers.md tells the talk from the sign-in, and the exit codes come back",
    async () => {
      const t = setUp({ codes: [77, 5], mode: "signin", browser: "ok", question: true });
      const at = (name: string) => join(t.root, name);
      for (const name of ["host", "me"]) {
        const made = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", at(name)]);
        expect(made.status).toBe(0);
      }
      // The script of the docs, with the stand-in for bob.
      const docs = readFileSync(new URL("../../docs/private-answers.md", import.meta.url), "utf8");
      const [, script = ""] = /```sh\n(#!\/bin\/sh\n[^`]*)```/.exec(docs) ?? [];
      const quoted = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
      const instead = (role: string) =>
        `exec env BOB_REMOTE_SSH_ROLE=${role} node ${quoted(FIXTURE)}`;
      const variables = {
        PATH: process.env.PATH ?? "",
        BOB_REMOTE_SSH_JSON: t.env.BOB_REMOTE_SSH_JSON,
      };
      const exported = Object.entries(variables).map(([k, v]) => `export ${k}=${quoted(v)}`);
      const login = script
        .replace("PATH=/usr/local/bin:$PATH", exported.join("\n"))
        .replace("exec bob talk agent-a", instead("login-talk"))
        .replace(/exec bob google sign-in .*/, instead("login-sign-in"));
      expect(login.split("BOB_REMOTE_SSH_ROLE=")).toHaveLength(3);
      writeFileSync(at("login"), login, { mode: 0o700 });
      const server = [
        ...[`HostKey ${at("host")}`, `AuthorizedKeysFile ${at("me.pub")}`, "StrictModes no"],
        ...["UsePAM no", "PidFile none", `ForceCommand ${at("login")}`],
      ];
      writeFileSync(at("sshd_config"), `${server.join("\n")}\n`);
      const client = [
        ...[`Host ${LOGIN}`, `User ${userInfo().username}`, `IdentityFile ${at("me")}`],
        ...["IdentitiesOnly yes", `UserKnownHostsFile ${at("known")}`, "LogLevel ERROR"],
        ...["StrictHostKeyChecking accept-new"],
        `ProxyCommand /usr/sbin/sshd -i -f ${at("sshd_config")}`,
      ];
      writeFileSync(at("ssh_config"), `${client.join("\n")}\n`);
      const ssh = `#!/bin/sh\nexec /usr/bin/ssh -F ${quoted(at("ssh_config"))} "$@"\n`;
      writeFileSync(join(t.bin, "ssh"), ssh, { mode: 0o755 });

      const talk = t.open();
      await talk.shows("question? ");
      talk.type("first\r");
      await talk.shows(`Signed in as ${ACCOUNT}. Calendars: 2.`);
      await until(
        () => talk.screen().split("question? ").length === 3,
        () => talk.screen(),
      );
      talk.type("second\r");
      expect(await talk.ends()).toBe(5);
      expect(talk.screen()).toContain("heard: first");
      expect(talk.screen()).toContain("heard: second");
      const seen = t.log().filter(({ role }) => role === "talk");
      expect(seen.map((entry) => entry.terminal)).toEqual([
        [true, true, true],
        [true, true, true],
      ]);
      expect(browserCalls(t).map(({ argv }) => argv)).toEqual([[String(askedFor(t))]]);
      expect(readGoogleGrant(t.host, AGENT)?.refreshToken?.reveal()).toBe("1//remote-refresh");
    },
    LIMIT,
  );
});

describe("bob talk --ssh: arguments (bob#613)", () => {
  const bad: Array<[string, string[]]> = [
    ["an option", ["--ssh=-G"]],
    ["a dot at the start", ["--ssh", ".x"]],
    ["an at sign at the start", ["--ssh", "@x"]],
    ["a letter that is not ASCII", ["--ssh", "zo\u00EB"]],
    ["one of 129 characters", ["--ssh", "a".repeat(129)]],
    ["a second one", ["--ssh", "a", "--ssh", "b"]],
    ["a second one after an equals sign", ["--ssh", "a", "--ssh=b"]],
    ["a second one after two equals signs", ["--ssh=a", "--ssh=b"]],
    ["a second one without a value", ["--ssh=a", "--ssh"]],
    ["a path", ["--ssh=a/../x"]],
    ["an agent beside it", ["agent-a", "--ssh", "x"]],
    ["another flag", ["--ssh", "x", "--model", "y"]],
    ["no login", ["--ssh"]],
  ];
  for (const [what, argv] of bad) {
    it(
      `arguments: ${what} is refused before any ssh`,
      async () => {
        const t = setUp({ codes: [0] });
        const talk = terminal(cleanups, ["node", BOB, "talk", ...argv], t.env, t.root);
        expect(await talk.ends()).toBe(2);
        expect(t.log()).toEqual([]);
      },
      LIMIT,
    );
  }

  for (const login of ["7", "_a", "a".repeat(128), "user@host.example", "A-1_b.c"]) {
    it(
      `arguments: ssh gets the login ${login.slice(0, 20)} as it is`,
      async () => {
        const t = setUp({ codes: [0] });
        expect(await t.open(login).ends()).toBe(0);
        expect(sshCalls(t).map(({ argv }) => argv?.at(-1))).toEqual([login]);
      },
      LIMIT,
    );
  }

  for (const [what, rest] of [
    ["questions from a pipe", "< /dev/null"],
    ["answers into a pipe", "| cat"],
  ] as const) {
    it(
      `arguments: ${what} are refused before any ssh`,
      async () => {
        const t = setUp({ codes: [0] });
        const run = `node "${BOB}" talk --ssh ${LOGIN} ${rest}; echo over`;
        const talk = terminal(cleanups, ["sh", "-c", run], t.env, t.root);
        await talk.shows("over");
        expect(talk.screen()).toContain("talk --ssh needs a terminal");
        expect(t.log()).toEqual([]);
      },
      LIMIT,
    );
  }
});

describe("bob talk: the provider registry (bob#669)", () => {
  it(
    "registry: talk --ssh works with a providers.yaml that is no YAML, and talk <agent> stops",
    async () => {
      const t = setUp({ codes: [0] });
      mkdirSync(join(t.home, ".config", "bob"), { recursive: true });
      writeFileSync(join(t.home, ".config", "bob", "providers.yaml"), "provider: [\n");
      expect(await t.open().ends()).toBe(0);
      const agent = terminal(cleanups, ["node", BOB, "talk", AGENT], t.env, t.root);
      expect(await agent.ends()).toBe(1);
      expect(agent.screen()).toContain("provider registry");
    },
    LIMIT,
  );
});
