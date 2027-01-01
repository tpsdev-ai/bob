// bob#613: `bob talk --ssh <login>`, on the owner's own computer. ssh has the terminal, and only its
// exit code comes back here. When that says that a sign-in is needed, a second ssh starts
// `bob google sign-in`, bob tries to start the browser here, and what Google's redirect brings is passed on.
// The verifier and the tokens never come here; the code is of no use without the verifier.

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { isatty } from "node:tty";
import { UsageError } from "../argv.js";
import { SIGN_IN_NEEDED } from "../talk.js";
import { CLIENT_ID } from "./credentials.js";
import { authorizationUrl, parseCallback, stateMatches } from "./oauth.js";
import { ACCOUNT, MAX_CALENDARS } from "./policy.js";
import { linesOf, SIGN_IN_SCOPE } from "./sign-in.js";
import { entryPresent } from "./store.js";

/** No forwarding of the ssh agent, X11 or ports, and no other ssh shares the connection. One that is
 * up and gets no answer ends within a minute; how long ssh tries to connect is left to ssh. */
const SSH = [
  ...["-a", "-x", "-o", "ClearAllForwardings=yes", "-o", "ControlPath=none"],
  ...["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "--"],
];
/** The logins that bob takes: fewer than ssh would, and never an option. */
const LOGIN = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,127}$/;
/** A state or a challenge: 32 bytes in base64url, whose last character has only four bits. */
const BYTES_32 = /^[\w-]{42}[AEIMQUYcgkosw048]$/;
/** How long the other machine has to end its command after its last line. */
const END_MS = 5_000;
/** The whole sign-in, from the connection to its last line; then it is given up. */
const SIGN_IN_LIMIT_MS = 10 * 60_000;
const PAGE = "bob has Google's answer. You can close this window and go back to the terminal.\n";

type Options = {
  readonly login: string;
  readonly hostRoot: string;
  /** A test's shorter limit for the whole sign-in; the command never sets it. */
  readonly signInLimitMs?: number;
};

const say = console.log;
/** A text of the other machine, as one short line; anything but a string says nothing readable. */
const plain = (text: unknown): string =>
  (typeof text === "string" ? text : "(no readable reason)")
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, " ")
    .slice(0, 1000);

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
    "The sign-in worked, but the talk asks for another one. Run the same command again in a few minutes.",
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

/** Opens the address; after the returned function is called, what becomes of the program is not shown. */
function openBrowser(address: string): () => void {
  let shown = true;
  const failed = (): void => {
    if (!shown) return;
    say(
      `The browser program did not start or ended with an error. If no page opened, open this address on this computer:\n${address}`,
    );
  };
  const program = process.platform === "darwin" ? "open" : "xdg-open";
  const child = spawn(program, [address], { stdio: "ignore" });
  child.on("error", failed);
  child.on("exit", (code) => {
    if (code !== 0) failed();
  });
  return () => {
    shown = false;
  };
}

/** The app at Google that this login's first sign-in had; undefined before that. */
function keptApp(file: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (err) {
    // A link to a file that is not there is in the way all the same.
    if ((err as NodeJS.ErrnoException).code === "ENOENT" && !entryPresent(file)) return undefined;
    throw err;
  }
  if (!CLIENT_ID.test(text)) throw new Error("it holds no app of Google");
  return text;
}

/** Keeps the app of a first sign-in, whole and never over one that is there; returns the one kept. */
function keepApp(file: string, clientId: string): string | undefined {
  const own = join(dirname(file), `.${randomUUID()}`); // no login starts with a dot
  const fd = openSync(own, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, clientId);
    } finally {
      closeSync(fd);
    }
    linkSync(own, file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  } finally {
    rmSync(own, { force: true });
  }
  return keptApp(file);
}

/** Whether `end` is the last line of a sign-in that worked, for this account. */
const isDone = (end: Record<string, unknown> | undefined, account: string): boolean =>
  end?.done === true &&
  end.account === account &&
  Number.isSafeInteger(end.calendars) &&
  (end.calendars as number) >= 0 &&
  (end.calendars as number) <= MAX_CALENDARS &&
  (end.days === undefined || (Number.isSafeInteger(end.days) && (end.days as number) >= 0));

/** The sign-in ran past its limit; `signIn` catches it. */
class TooLong extends Error {}

/** One sign-in; true only when the other machine has confirmed it and the id of its app is kept here. */
async function signIn({ login, hostRoot, signInLimitMs }: Options): Promise<boolean> {
  const no = (why: string): false => {
    say(`Not signed in: ${why}`);
    return false;
  };
  // The first sign-in decides which app at Google this login has. That is read, and the folder
  // tried, before anything is asked at Google; and read again just before the page opens.
  const file = join(hostRoot, "sign-ins", login);
  const unusable = (err: unknown): false =>
    no(`${file} cannot be used, so no page opened: ${plain((err as Error).message)}`);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    accessSync(dirname(file), constants.W_OK | constants.X_OK);
    keptApp(file);
  } catch (err) {
    return unusable(err);
  }
  const listener = await listen();
  // The whole conversation has one limit, from before ssh starts. The clock decides too, as in `over`.
  const limitMs = signInLimitMs ?? SIGN_IN_LIMIT_MS;
  const latest = performance.now() + limitMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TooLong()), limitMs);
  });
  const inTime = (): void => {
    if (performance.now() > latest) throw new TooLong();
  };
  let stop = (): unknown => undefined;
  /** Whether ssh has taken Google's code for the other machine. */
  let codeSent = false;
  try {
    const ssh = spawn("ssh", ["-T", ...SSH, login], { stdio: ["pipe", "pipe", "inherit"] });
    stop = () => ssh.kill();
    // A connection that ends is seen at its last line.
    ssh.on("error", () => {});
    const ended = new Promise<number | null>((resolve) => ssh.on("close", resolve));
    ssh.stdin.on("error", () => {});
    /** Whether ssh took the line. */
    const send = (value: object): Promise<boolean> =>
      new Promise((resolve) => {
        ssh.stdin.write(`${JSON.stringify(value)}\n`, (err) => resolve(!err));
      });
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
    /** Whether no more output comes from the other machine, and its command ends with 0 in time. */
    const over = async (): Promise<boolean> => {
      ssh.stdin.end();
      // A busy computer can run the timer late, so the clock decides too.
      const latest = performance.now() + END_MS;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), END_MS);
      });
      const clean = async (): Promise<boolean> => {
        const rest = await lines.next().catch(() => undefined);
        const ok = rest?.done === true && rest.value === "" && (await ended) === 0;
        return ok && performance.now() <= latest;
      };
      return await Promise.race([clean(), late]).finally(() => clearTimeout(timer));
    };
    const within = async <T>(work: Promise<T>): Promise<T> => {
      const got = await Promise.race([work, late]);
      inTime();
      return got;
    };
    void send({ port: listener.port });
    const first = await within(next());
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
    let known: string | undefined;
    try {
      known = keptApp(file);
    } catch (err) {
      return unusable(err);
    }
    if (known !== undefined && known !== sign.clientId) {
      return no(
        `the other machine names another app at Google than at its first sign-in, so no page opened; if you changed the app, remove ${file}`,
      );
    }
    inTime(); // the file was read once more
    listener.expect(sign.state);
    say(
      `bob tries to open your browser for a sign-in at Google. Sign in as ${plain(sign.account)}, not with your own account, and tick both boxes. Ctrl-C ends the wait here.`,
    );
    inTime(); // a terminal that is held up holds up the line above
    const stopBrowser = openBrowser(sign.address);
    const last = next();
    const answer = await within(Promise.race([listener.answer, last.then(() => undefined)]));
    // Nobody waits for the browser any more: a later failure of its program is not shown.
    stopBrowser();
    if (answer !== undefined) {
      const sending = send(answer).then((sent) => {
        codeSent = sent && "code" in answer;
      });
      await within(sending);
    }
    const end = await within(last);
    if (end?.refused !== undefined) return no(plain(end.refused));
    // Without a code that ssh has taken the other machine cannot have a new sign-in.
    if (!codeSent) {
      return no(
        "the other machine ended this without a code from Google, so there is no new sign-in. Run the same command again.",
      );
    }
    if (end?.unconfirmed !== undefined) {
      say(`Not confirmed: ${plain(end.unconfirmed)}. Run the same command again.`);
      return false;
    }
    if (!isDone(end, sign.account) || !(await over())) {
      return no(
        "the other machine did not confirm it after Google's code was sent, so it may have worked all the same. Run the same command again.",
      );
    }
    say(`Signed in as ${sign.account}. Calendars: ${end?.calendars}.`);
    if (end?.days !== undefined) {
      say(
        `Google ends this access in ${end.days} days. If the app at Google is in "Testing", set it to "In production" and sign in again.`,
      );
    }
    try {
      const kept = keepApp(file, sign.clientId);
      if (kept === sign.clientId) return true;
      if (kept === undefined) {
        say(`Nothing is kept in ${file} any more. Run the same command again.`);
        return false;
      }
      say(`Another sign-in kept another app at Google in ${file}; is that the right machine?`);
    } catch (err) {
      say(`The app at Google could not be kept in ${file}: ${plain((err as Error).message)}`);
    }
    return false;
  } catch (err) {
    if (err instanceof TooLong) {
      return no(
        codeSent
          ? "the sign-in was not finished within ten minutes. Google's code was already sent, so it may have worked all the same. Run the same command again."
          : "the sign-in was not finished within ten minutes. Run the same command again.",
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    listener.close();
    stop();
  }
}
