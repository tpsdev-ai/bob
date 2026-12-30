// bob#613: `bob talk --ssh <login>`, on the owner's own computer. ssh has the terminal, and only its
// exit code comes back here. When that says that Google gives bob no access, a second ssh starts
// `bob google sign-in`, the browser opens here, and what Google's redirect brings is passed on. The
// verifier and the tokens never come here; the code is of no use without the verifier.

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { isatty } from "node:tty";
import { UsageError } from "../argv.js";
import { SIGN_IN_NEEDED } from "../talk.js";
import { CLIENT_ID } from "./credentials.js";
import { authorizationUrl, parseCallback, stateMatches } from "./oauth.js";
import { ACCOUNT } from "./policy.js";
import { linesOf, SIGN_IN_SCOPE } from "./sign-in.js";

/** No forwarding of the ssh agent, X11 or ports, no other ssh shares the connection, a dead one ends in a minute. */
const SSH = [
  ...["-a", "-x", "-o", "ClearAllForwardings=yes", "-o", "ControlPath=none"],
  ...["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"],
];
/** An ssh login: a name of ~/.ssh/config, a host name or user@host; never an option. */
const LOGIN = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/;
/** A state or a challenge: 32 bytes. */
const BYTES_32 = /^[\w-]{43}$/;
const PAGE = "bob has Google's answer. You can close this window and go back to the terminal.\n";

type Options = { readonly login: string; readonly hostRoot: string };

const say = console.log;
/** A text of the other machine, as one short line. */
const plain = (text: unknown): string => String(text).replace(/\p{C}/gu, " ").slice(0, 1000);

/** The talk in this terminal; its exit code. ssh takes no keys for itself: `~` and Ctrl-Z would
 * stop it alone. */
function talk(login: string): number {
  const { error, status } = spawnSync("ssh", ["-t", "-e", "none", ...SSH, login], {
    stdio: "inherit",
  });
  if (error !== undefined) throw new Error(`bob: ssh did not start: ${error.message}`);
  return status ?? 1;
}

/** Runs `bob talk --ssh`; the exit code. */
export async function talkOverSsh(opts: Options): Promise<number> {
  if (!LOGIN.test(opts.login)) throw new UsageError("talk --ssh: that is no ssh login");
  // Without a terminal here there is none there, and the login would start a sign-in.
  if (!isatty(0) || !isatty(1))
    throw new UsageError("talk --ssh needs a terminal, not a pipe or a file");
  const first = talk(opts.login);
  if (first !== SIGN_IN_NEEDED) return first;
  if (!(await signIn(opts))) return 1;
  const second = talk(opts.login);
  if (second !== SIGN_IN_NEEDED) return second;
  say(
    "Google took the sign-in, but gives no access yet. Run the same command again in a few minutes.",
  );
  return 1;
}

/** Waits for Google's redirect. A request without the sign-in's state gets 404, and the wait goes on. */
async function listen() {
  let state: string | undefined;
  let settle = (_answer: object): void => {};
  const answer = new Promise<object>((resolve) => {
    settle = resolve;
  });
  const server = createServer((req, res) => {
    const got = parseCallback(req.method, req.url);
    const ours =
      (got.kind === "code" || got.kind === "denied") &&
      state !== undefined &&
      got.state !== undefined &&
      stateMatches(got.state, state);
    res.writeHead(ours ? 200 : 404, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    res.end(ours ? PAGE : "");
    if (!ours) return;
    settle(got.kind === "code" ? { code: got.code.reveal(), state } : { error: "denied", state });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    answer,
    expect: (value: string) => {
      state = value;
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** What the other machine asks for; undefined unless its address is, to the letter, the one that
 * bob builds: Google's page, the two permissions to read, the redirect to `port`, and an app, an
 * account, a state and a challenge that look like it. */
function wanted(open: unknown, port: number) {
  if (typeof open !== "string" || !URL.canParse(open)) return undefined;
  const asked = new URL(open).searchParams;
  const [clientId, state, challenge, account] = (
    ["client_id", "state", "code_challenge", "login_hint"] as const
  ).map((key) => asked.get(key) ?? "") as [string, string, string, string];
  const redirectUri = `http://127.0.0.1:${port}`;
  const own = { clientId, redirectUri, scope: SIGN_IN_SCOPE, state, challenge, account };
  const right =
    authorizationUrl(own) === open &&
    CLIENT_ID.test(clientId) &&
    ACCOUNT.test(account) &&
    BYTES_32.test(state) &&
    BYTES_32.test(challenge);
  return right ? { address: open, clientId, state, account } : undefined;
}

function openBrowser(address: string): void {
  const failed = (): void =>
    say(`No browser opened. Open this address in a browser on this computer:\n${address}`);
  const program = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(program, [address], { stdio: "ignore" });
  child.on("error", failed);
  child.on("exit", (code) => {
    if (code !== 0) failed();
  });
}

/** One sign-in; whether the other machine has kept it. */
async function signIn({ login, hostRoot }: Options): Promise<boolean> {
  const listener = await listen();
  const ssh = spawn("ssh", ["-T", ...SSH, login], { stdio: ["pipe", "pipe", "inherit"] });
  // A connection that ends is seen at its last line.
  ssh.on("error", () => {});
  ssh.stdin.on("error", () => {});
  const send = (value: object) => ssh.stdin.write(`${JSON.stringify(value)}\n`);
  const lines = linesOf(ssh.stdout);
  const next = async (): Promise<Record<string, unknown> | undefined> => {
    try {
      const { value, done } = await lines.next();
      const parsed = done ? undefined : JSON.parse(value);
      return parsed !== null && typeof parsed === "object" ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const no = (why: string): false => {
    say(`Not signed in: ${why}`);
    return false;
  };
  try {
    send({ port: listener.port });
    const first = await next();
    if (first?.refused !== undefined) return no(plain(first.refused));
    if (first === undefined) {
      return no(`the login ${login} did not start bob's sign-in (docs/private-answers.md)`);
    }
    const sign = wanted(first.open, listener.port);
    if (sign === undefined) {
      return no(
        "the other machine asked for another page than Google's sign-in for bob, so none opened; is bob the same version on both?",
      );
    }
    // The first sign-in decides which app at Google this login has.
    const file = join(hostRoot, "sign-ins", login);
    const known = existsSync(file) ? readFileSync(file, "utf8").trim() : undefined;
    if (known !== undefined && known !== sign.clientId) {
      return no(
        `the other machine names another app at Google than last time, so no page opened; if you changed the app, remove ${file}`,
      );
    }
    listener.expect(sign.state);
    say(
      `Google asks for a sign-in; your browser opens. Sign in as ${plain(sign.account)}, not with your own account, and tick both boxes. Ctrl-C stops this.`,
    );
    openBrowser(sign.address);
    const last = next();
    const answer = await Promise.race([listener.answer, last.then(() => undefined)]);
    if (answer !== undefined) send(answer);
    const end = await last;
    if (end?.refused !== undefined) return no(plain(end.refused));
    // Without a code from Google there is nothing that the other machine can have kept.
    const passedOn = answer !== undefined && "code" in answer;
    if (end?.done !== true || !passedOn) {
      return no(
        passedOn
          ? "the connection ended after Google's code was passed on, so it may have worked all the same. Run the same command again."
          : "the connection ended; nothing was changed. Run the same command again.",
      );
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, sign.clientId, { mode: 0o600 });
    say(`Signed in as ${plain(end.account)}. Calendars: ${plain(end.calendars)}.`);
    if (end.days !== undefined) {
      say(
        `Google ends this access in ${plain(end.days)} days. If the app at Google is in "Testing", set it to "In production" and sign in again.`,
      );
    }
    return true;
  } finally {
    listener.close();
    ssh.kill();
  }
}
