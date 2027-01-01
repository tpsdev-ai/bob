#!/usr/bin/env node
// bob#613: stands in on PATH as `ssh`, `open` and `xdg-open` for test/shell/remote-talk-613.test.ts,
// and behind a real ssh as what the login starts there. The talk half logs its terminal and ends
// with the next exit code of a list. The sign-in half calls the BUILT runGoogleSignIn with a fake
// Google and a receipt store that keeps nothing, or plays another machine from a script (`mode`).
import childProcess from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isatty } from "node:tty";
import { authorizationUrl } from "../../../dist/shell/google-broker/oauth.js";
import { runGoogleSignIn } from "../../../dist/shell/google-broker/sign-in.js";

const role = process.env.BOB_REMOTE_SSH_ROLE ?? basename(process.argv[1] ?? "");
const conf = JSON.parse(process.env.BOB_REMOTE_SSH_JSON ?? "{}");
const dir = conf.dir;
const AGENT = "agent-a";
const ACCOUNT = "agent-a@example.com";
const OWN = "agent-a@example.com";
const SCOPE = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
].join(" ");

const CODE = "4/0code-1";

// Time Machine's tool is not started: the folder of the test counts as taken out.
childProcess.execFile = (_file, _args, _options, done) => done(null, { stdout: "[Excluded]" });
syncBuiltinESMExports();

const log = (entry) => appendFileSync(join(dir, "log"), `${JSON.stringify(entry)}\n`);

if (role === "open" || role === "xdg-open") {
  await browser(process.argv[2] ?? "");
  process.exit(0);
}

if (role === "ssh") log({ role: "ssh", argv: process.argv.slice(2) });
else if (role !== "login-talk" && role !== "login-sign-in") process.exit(2);

if (role === "login-talk" || process.argv.includes("-t")) {
  log({ role: "talk", terminal: [0, 1, 2].map((fd) => isatty(fd)) });
  if (conf.question === true) {
    process.stdout.write("question? ");
    process.stdout.write(`heard: ${await firstLine()}\n`);
  }
  if (conf.checkPort === true && existsSync(join(dir, "port"))) {
    // After the sign-in, the listener of the client must be gone.
    await sleep(100);
    const port = Number(readFileSync(join(dir, "port"), "utf8"));
    const open = await reach(port);
    writeFileSync(join(dir, "port-after"), open ? "open" : "closed");
  }
  process.exit(nextCode());
}

await signIn();
process.exit(process.exitCode ?? 0);

/** The next code of the list in `codes.json`, which the test fills; 1 when there is none. */
function nextCode() {
  const codes = JSON.parse(readFileSync(join(dir, "codes.json"), "utf8"));
  const code = codes.shift();
  writeFileSync(join(dir, "codes.json"), JSON.stringify(codes));
  return typeof code === "number" ? code : 1;
}

/** Whether the port takes a connection. The command waits for this process, so it answers nothing. */
function reach(port) {
  return new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });
}

async function browser(address) {
  log({ role, argv: process.argv.slice(2) });
  if (conf.browser === "none") return;
  // The address is Google's page; the listener it must reach is the redirect.
  const auth = new URL(address);
  const target = new URL(auth.searchParams.get("redirect_uri") ?? "http://127.0.0.1:0");
  const port = Number(target.port);
  const state = auth.searchParams.get("state") ?? "";
  writeFileSync(join(dir, "port"), String(port));
  if (conf.browser === "exit1") process.exit(1);
  if (conf.browser === "late-error") {
    // It answers, and ends with an error after the sign-in has its answer.
    await hit(port, `/?code=${CODE}&state=${encodeURIComponent(state)}`);
    writeFileSync(join(dir, "browser-done"), "1");
    await sleep(conf.delayMs ?? 300);
    process.exit(1);
  }
  if (conf.browser === "delay") {
    await sleep(conf.delayMs ?? 60_000);
    return;
  }
  if (conf.browser === "deny") {
    await hit(port, `/?error=access_denied&state=${encodeURIComponent(state)}`);
    writeFileSync(join(dir, "browser-done"), "1");
    return;
  }
  if (conf.browser === "foreign") {
    const other = randomBytes(32).toString("base64url");
    const foreign = [
      ["GET", "/"],
      ["GET", "/favicon.ico"],
      ["GET", "/?code=code-x"],
      ["GET", `/?code=code-x&state=${other}`],
      ["GET", "/?error=denied"],
      ["GET", `/?state=${state}`],
      ["GET", `/elsewhere?code=code-x&state=${state}`],
      ["POST", `/?code=code-x&state=${state}`],
    ];
    for (const [method, path] of foreign) {
      const status = await hit(port, path, method);
      appendFileSync(join(dir, "foreign"), `${method} ${path} ${status}\n`);
    }
    await hit(port, `/?code=${CODE}&state=${encodeURIComponent(state)}`);
    writeFileSync(join(dir, "browser-done"), "1");
    return;
  }
  if (conf.meanwhile !== undefined) writeFileSync(conf.meanwhile.file, conf.meanwhile.text);
  if (conf.spoil !== undefined) {
    // The folder that takes the app's id is a file from now on.
    rmSync(conf.spoil, { recursive: true });
    writeFileSync(conf.spoil, "");
  }
  await hit(port, `/?code=${CODE}&state=${encodeURIComponent(state)}`);
  writeFileSync(join(dir, "browser-done"), "1");
}

function hit(port, path, method = "GET") {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port, path, method }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", () => resolve(0));
    req.end();
  });
}

/** The sign-in half. `conf.mode` decides what the other machine sends. */
async function signIn() {
  if (conf.mode === "lines") {
    if (conf.hearPort === true) log({ role: "port", line: JSON.parse(await firstLine()) });
    const lines = conf.lines ?? ["hi"];
    for (const line of lines) process.stdout.write(`${line}\n`);
    if (conf.stay === true) {
      await sleep(conf.surviveMs ?? 2_000);
      writeFileSync(join(dir, "survived"), "1");
    }
    return;
  }
  if (conf.mode === "deaf") {
    // It stops reading before Google's code comes, and says all the same that it is done.
    const openPort = Number(JSON.parse(await firstLine()).port);
    process.stdin.destroy();
    closeQuietly(0);
    process.stdout.write(`${JSON.stringify({ open: tampered(openPort) })}\n`);
    while (!existsSync(join(dir, "browser-done"))) await sleep(20);
    await sleep(300);
    process.stdout.write(`${JSON.stringify(conf.refusedLine)}\n`);
    return;
  }
  if (conf.mode === "open-refused") {
    // The address and a refusal in one write, so the refusal can arrive before the browser's error.
    const openPort = Number(JSON.parse(await firstLine()).port);
    const address = `${JSON.stringify({ open: tampered(openPort) })}\n`;
    process.stdout.write(`${address}${JSON.stringify(conf.refusedLine ?? { refused: "no" })}\n`);
    return;
  }
  if (conf.mode === "open-hold") {
    // It names its address and then says nothing more, for as long as the test lets it.
    const hello = JSON.parse(await firstLine());
    if (conf.hearPort === true) log({ role: "port", line: hello });
    process.stdout.write(`${JSON.stringify({ open: tampered(hello.port) })}\n`);
    await sleep(conf.holdMs ?? 60_000);
    log({ role: "held" });
    return;
  }
  if (conf.mode === "cut-before" || conf.mode === "cut-after" || conf.mode === "refused-line") {
    const openPort = Number(JSON.parse(await firstLine()).port);
    await sleep(conf.openMs ?? 0);
    process.stdout.write(`${JSON.stringify({ open: tampered(openPort) })}\n`);
    if (conf.mode === "cut-before") {
      if (conf.refusedLine) process.stdout.write(`${JSON.stringify(conf.refusedLine)}\n`);
      return;
    }
    await firstLine();
    await sleep(conf.lineMs ?? 0);
    if (conf.mode === "refused-line") {
      log({ role: "last-line" });
      process.stdout.write(`${JSON.stringify(conf.refusedLine ?? { refused: "no" })}\n`);
      process.stdout.write(conf.after ?? "");
      if (conf.stay === true) await sleep(60_000);
      if (conf.lateMs !== undefined) {
        // It does not listen when it is told to end, and ends well, but late.
        process.on("SIGTERM", () => {});
        await sleep(conf.lateMs);
      }
      process.exitCode = conf.exit ?? 0;
    }
    return;
  }
  // The built function of `bob google sign-in`.
  const state = { challenge: "", redirectUri: "" };
  const out = (line) => {
    const parsed = JSON.parse(line);
    log({ role: "out", line: parsed });
    if (typeof parsed.open === "string") {
      // Another first sign-in ends before this one names its address.
      if (conf.earlier) writeFileSync(conf.earlier.file, conf.earlier.text);
      const url = new URL(parsed.open);
      state.challenge = url.searchParams.get("code_challenge") ?? "";
      state.redirectUri = url.searchParams.get("redirect_uri") ?? "";
    }
    process.stdout.write(`${line}\n`);
  };
  const code = await runGoogleSignIn({
    hostRoot: conf.hostRoot,
    agent: AGENT,
    grantPath: conf.grantPath,
    egress: { fetch: google(state), env: () => ({}), timeoutMs: 5000 },
    receipts: { write: async () => {} },
    input: process.stdin,
    out,
    timeoutMs: 30_000,
  });
  process.exitCode = code;
}

function closeQuietly(fd) {
  try {
    closeSync(fd);
  } catch {
    // destroy() has closed it
  }
}

/** The first line of stdin, without its newline. */
function firstLine() {
  return new Promise((resolve) => {
    let held = "";
    const onData = (chunk) => {
      held += chunk.toString("utf8");
      const end = held.indexOf("\n");
      if (end >= 0) {
        process.stdin.off("data", onData);
        resolve(held.slice(0, end));
      }
    };
    process.stdin.on("data", onData);
  });
}

function tampered(openPort) {
  const state = randomBytes(32).toString("base64url");
  const challenge = randomBytes(32).toString("base64url");
  const redirect = `http://127.0.0.1:${openPort}`;
  const own = {
    clientId: conf.clientId,
    redirectUri: redirect,
    scope: SCOPE,
    state,
    challenge,
    account: ACCOUNT,
  };
  const url = new URL(authorizationUrl(own));
  const q = url.searchParams;
  switch (conf.tamper) {
    case "site":
      url.host = "accounts.example.com";
      break;
    case "http":
      url.protocol = "http:";
      break;
    case "page":
      url.pathname = "/o/oauth2/v3/auth";
      break;
    case "scope":
      q.set("scope", `${q.get("scope")} https://www.googleapis.com/auth/drive.readonly`);
      break;
    case "redirect":
      q.set("redirect_uri", `http://127.0.0.1:${openPort + 1}`);
      break;
    case "extra":
      q.set("next", "1");
      break;
    case "empty-state":
      q.set("state", "");
      break;
    case "loose-state":
      // 43 characters, but not what 32 bytes give: the last one has bits that do not count.
      q.set("state", `${state.slice(0, 42)}B`);
      break;
    case "loose-challenge":
      q.set("code_challenge", `${challenge.slice(0, 42)}B`);
      break;
    case "short-challenge":
      q.set("code_challenge", challenge.slice(1));
      break;
    case "no-app":
      q.set("client_id", "");
      break;
    case "app-of-two-lines":
      q.set("client_id", `${conf.clientId}\n${conf.clientId}`);
      break;
    case "text-as-account":
      q.set("login_hint", "yourself");
      break;
    case "no-hint":
      q.delete("login_hint");
      break;
    case "capitals":
      // The same page for a browser, but not to the letter: `URL` would write it small.
      return url.toString().replace("accounts.google.com", "ACCOUNTS.google.com");
    case "number":
      return 7;
    default:
      break;
  }
  return url.toString();
}

/** A Google that takes only its own code, from bob's app, with the verifier of the address it printed. */
function google(state) {
  return async (url, init) => {
    if (url === "https://oauth2.googleapis.com/token") {
      const form = new URLSearchParams(init.body ?? "");
      const ok =
        createHash("sha256")
          .update(form.get("code_verifier") ?? "", "ascii")
          .digest("base64url") === state.challenge &&
        form.get("redirect_uri") === state.redirectUri &&
        form.get("code") === CODE &&
        form.get("client_id") === conf.clientId;
      if (!ok) return reply(400, { error: "invalid_grant" });
      return reply(200, {
        access_token: "access-remote",
        refresh_token: "1//remote-refresh",
        expires_in: 3599,
        scope: SCOPE,
        // Google leaves it out when the access has no end.
        ...(conf.days ? { refresh_token_expires_in: conf.days * 86_400 } : {}),
      });
    }
    const path = new URL(url).pathname;
    if (path === "/gmail/v1/users/me/profile") return reply(200, { emailAddress: ACCOUNT });
    if (path === "/gmail/v1/users/me/labels") {
      return reply(200, {
        labels: [
          { id: "INBOX", name: "INBOX", type: "system" },
          { id: "Label_4242", name: "Receipts", type: "user" },
        ],
      });
    }
    if (path.startsWith("/calendar/v3/users/me/calendarList/")) {
      const id = decodeURIComponent(path.slice("/calendar/v3/users/me/calendarList/".length));
      return reply(200, { id, accessRole: id === OWN ? "owner" : "reader" });
    }
    return reply(404, {});
  };
}

function reply(status, json) {
  return {
    status,
    body: (async function* () {
      yield new TextEncoder().encode(JSON.stringify(json));
    })(),
  };
}
