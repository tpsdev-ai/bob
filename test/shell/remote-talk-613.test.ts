// bob#613: `bob talk --ssh`, on the owner's own computer. The built command runs under node in a
// real terminal. A stand-in on PATH is `ssh`, `open` and `xdg-open`: it ends a talk with a listed
// exit code, or runs the BUILT `bob google sign-in` against a fake Google, or the browser fetches
// the redirect.
import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Secret } from "../../src/shell/google-broker/keychain.js";
import { readGoogleGrant, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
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
  };
  writeFileSync(join(state, "codes.json"), JSON.stringify(options.codes ?? [0]));
  const env = {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: home,
    TMPDIR: root,
    TERM: "xterm",
    NODE_NO_WARNINGS: "1",
    BOB_REMOTE_SSH_JSON: JSON.stringify(conf),
  };
  const log = (): Array<{ role: string; argv?: string[]; line?: object }> => {
    const path = join(state, "log");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line));
  };
  const signIns = join(home, ".bob", "host", "sign-ins", LOGIN);
  return {
    root,
    home,
    state,
    host,
    bin,
    env,
    signIns,
    log,
    open: () => terminal(cleanups, ["node", BOB, "talk", "--ssh", LOGIN], env, root),
  };
}
type Fixture = ReturnType<typeof setUp>;
const sshCalls = (t: Fixture) => t.log().filter(({ role }) => role === "ssh");
const browserCalls = (t: Fixture) => t.log().filter(({ role }) => role !== "ssh" && role !== "out");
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
        const t = setUp({ codes: [code] });
        const talk = t.open();
        expect(await talk.ends()).toBe(code);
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
      expect(readFileSync(join(t.state, "port-after"), "utf8")).toBe("closed");
      const calls = sshCalls(t).map(({ argv }) => argv);
      expect(calls).toEqual([TALK_ARGS, ["-T", ...SSH_ARGS, LOGIN], TALK_ARGS]);
      expect(browserCalls(t)).toHaveLength(1);
      const grant = readGoogleGrant(t.host, AGENT);
      expect(grant?.refreshToken instanceof Secret ? grant.refreshToken.reveal() : undefined).toBe(
        "1//remote-refresh",
      );
      expect(readFileSync(t.signIns, "utf8")).toBe(CLIENT_ID);
    },
    LIMIT,
  );

  const tampered = [
    "site",
    "http",
    "page",
    "scope",
    "redirect",
    "extra",
    "empty-state",
    "short-challenge",
    "no-app",
    "app-of-two-lines",
    "text-as-account",
    "no-hint",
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
    "other-app: the same client id goes on",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      mkdirSync(join(t.home, ".bob", "host", "sign-ins"), { recursive: true });
      writeFileSync(t.signIns, CLIENT_ID);
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      expect(talk.screen()).toContain("Signed in as");
    },
    LIMIT,
  );

  it(
    "refused: a grant with its tokens in the keychain is refused before a page opens",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "ok" });
      writeGooglePolicy(t.host, basePolicy());
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain(
        "Not signed in: the tokens of the agent's Google grant are in",
      );
      expect(browserCalls(t)).toEqual([]);
      expect(existsSync(t.signIns)).toBe(false);
    },
    LIMIT,
  );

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
        expect(talk.screen()).toContain("nothing was changed");
        expect(sshCalls(t)).toHaveLength(2);
        expect(existsSync(t.signIns)).toBe(false);
      },
      LIMIT,
    );
  }

  it(
    "refused: denied at Google is one line, no talk, and no file",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "deny" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("Not signed in: the consent was not given at Google");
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
        refusedLine: { refused: "first\nsecond\u001B[31mred\u001B[0m" },
      });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      const screen = talk.screen();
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
    "cut: a connection that ends before the code changes nothing",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "cut-before", browser: "none" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("the connection ended; nothing was changed");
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
    "no-browser: a browser program that ends with 1 still signs in, and the address is shown once",
    async () => {
      const t = setUp({ codes: [77, 0], mode: "signin", browser: "exit1" });
      const talk = t.open();
      expect(await talk.ends()).toBe(0);
      const screen = talk.screen();
      expect(screen.split("No browser opened.").length - 1).toBe(1);
      expect(screen).toContain("Signed in as");
    },
    LIMIT,
  );

  it(
    "once: a talk that ends with 77 again after the sign-in ends with 1, and never signs in twice",
    async () => {
      const t = setUp({ codes: [77, 77], mode: "signin", browser: "ok" });
      const talk = t.open();
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).toContain("Google took the sign-in, but gives no access yet");
      expect(sshCalls(t)).toHaveLength(3);
    },
    LIMIT,
  );
});

describe("bob talk --ssh: arguments (bob#613)", () => {
  const bad: Array<[string, string[]]> = [
    ["an option", ["--ssh=-G"]],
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

  it(
    "arguments: no terminal is refused before any ssh",
    async () => {
      const t = setUp({ codes: [0] });
      const run = spawnSync("node", [BOB, "talk", "--ssh", LOGIN], {
        env: t.env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(run.status).toBe(2);
      expect(t.log()).toEqual([]);
    },
    LIMIT,
  );
});
