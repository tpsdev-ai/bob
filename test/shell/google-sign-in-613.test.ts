// bob#613: `bob google sign-in` takes a sign-in from a browser on another computer, and the
// token stays in the grant's own file. The other program is a PassThrough here; Google is a
// fake that takes the one code only from bob's app, for the address's own PKCE challenge and
// redirect, and answers a check only with the access token that it gave out for that code.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { inspect, isDeepStrictEqual } from "node:util";
import type { BrokerReceiptStore } from "../../src/shell/google-broker/core.js";
import { memoryKeychain, Secret } from "../../src/shell/google-broker/keychain.js";
import {
  type GooglePolicy,
  googleLifecycleLockPath,
  googlePolicyDir,
  googlePolicyPath,
  readGoogleGrant,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { runGoogleSignIn } from "../../src/shell/google-broker/sign-in.js";
import { runGoogleCommand } from "../../src/shell/google-command.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import * as record from "../../src/shell/trail/record.js";
import {
  ACCOUNT,
  AGENT,
  basePolicy,
  CLIENT_ID,
  CLIENT_SECRET,
  type FakeReply,
  fakeEgress,
  formOf,
  memoryReceipts,
  OWN_CALENDAR,
  REVOKE_URL,
  type SeenFetch,
  SHARED_CALENDAR,
  TOKEN_URL,
  USER_LABEL_ID,
  writeOAuthClient,
} from "./google-fake-478.js";
import { failClose, holdLock, isHeld, watchWrites } from "./google-locks-613.js";

const OLD_TOKEN = "1//old-refresh";
const NEW_ACCESS = "ya29.new-access";
const NEW_REFRESH = "1//new-refresh";
const CODE_VALUE = "code-1";
const PORT = 51234;
// Written out here: the two permissions are part of what the owner is asked.
const MAIL_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
const CALENDAR_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const SCOPES = `${MAIL_SCOPE} ${CALENDAR_SCOPE}`;

let hostRoot: string;
/** The built commands that a test started. */
const children: ReturnType<typeof spawn>[] = [];

beforeEach(() => {
  hostRoot = mkdtempSync(join(tmpdir(), "bob-613-signin-"));
});

afterEach(() => {
  for (const c of children.splice(0)) c.kill("SIGKILL");
  rmSync(hostRoot, { recursive: true, force: true });
});

const grantPath = () => join(hostRoot, "grant-request.json");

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
      { id: OWN_CALENDAR, role: "own" },
      { id: SHARED_CALENDAR, role: "share" },
    ],
    labels: ["Receipts"],
    fields: ["from", "to", "subject", "date", "body", "summary", "start", "end"],
    limits: { task: {}, daily: { requests: 1000, items: 10_000, decodedBytes: 64 * 1024 * 1024 } },
    lanModelPins: ["192.168.1.20"],
    ...over,
  };
}

interface GoogleOver {
  /** The answer's `scope`: default both read scopes; null omits it; a string is sent as is. */
  scope?: string | null;
  /** The answer's `refresh_token`: default NEW_REFRESH; null omits it. */
  refresh?: string | null;
  /** The answer's `access_token`: default NEW_ACCESS; null omits it. */
  access?: string | null;
  refreshExpiresIn?: number;
  tokenStatus?: number;
  account?: string;
  labels?: () => FakeReply;
  calendar?: (id: string) => FakeReply | Promise<FakeReply>;
  proxy?: Record<string, string | undefined>;
  /** Runs while the code is exchanged. */
  onToken?: () => void;
}

function google(over: GoogleOver = {}) {
  let challenge = "";
  let redirectUri = "";
  let issued: unknown;
  const g = fakeEgress(async (req: SeenFetch): Promise<FakeReply> => {
    if (req.url === TOKEN_URL) {
      over.onToken?.();
      const form = formOf(req);
      if (over.tokenStatus !== undefined) {
        return { status: over.tokenStatus, json: { error: "invalid_grant" } };
      }
      const { code_verifier: verifier, ...rest } = form;
      const right = {
        grant_type: "authorization_code",
        code: CODE_VALUE,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: redirectUri,
      };
      const verifierOk =
        typeof verifier === "string" &&
        createHash("sha256").update(verifier, "ascii").digest("base64url") === challenge;
      if (!verifierOk || !isDeepStrictEqual(rest, right)) {
        return { status: 400, json: { error: "invalid_grant" } };
      }
      const json: Record<string, unknown> = { expires_in: 3599, token_type: "Bearer" };
      if (over.access !== null) json.access_token = over.access ?? NEW_ACCESS;
      if (over.scope !== null) json.scope = over.scope ?? SCOPES;
      if (over.refresh !== null) json.refresh_token = over.refresh ?? NEW_REFRESH;
      if (over.refreshExpiresIn !== undefined) {
        json.refresh_token_expires_in = over.refreshExpiresIn;
      }
      issued = json.access_token;
      return { json };
    }
    if (req.url === REVOKE_URL) return { status: 200, json: {} };
    const bearer = new Headers(req.headers).get("authorization");
    if (issued === undefined || bearer !== `Bearer ${issued}`) return { status: 401, json: {} };
    const path = new URL(req.url).pathname;
    if (path === "/gmail/v1/users/me/profile") {
      return { json: { emailAddress: over.account ?? ACCOUNT } };
    }
    if (path === "/gmail/v1/users/me/labels") {
      return (
        over.labels?.() ?? {
          json: {
            labels: [
              { id: "INBOX", name: "INBOX", type: "system" },
              { id: USER_LABEL_ID, name: "Receipts", type: "user" },
            ],
          },
        }
      );
    }
    if (path.startsWith("/calendar/v3/users/me/calendarList/")) {
      const id = decodeURIComponent(path.slice("/calendar/v3/users/me/calendarList/".length));
      return (
        over.calendar?.(id) ?? {
          json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "reader" },
        }
      );
    }
    return { status: 404, json: {} };
  }, over.proxy ?? {});
  return {
    ...g,
    setOpen(url: URL) {
      challenge = url.searchParams.get("code_challenge") ?? "";
      redirectUri = url.searchParams.get("redirect_uri") ?? "";
    },
    paths: () => g.seen.map((s) => (s.url === TOKEN_URL ? "token" : new URL(s.url).pathname)),
  };
}

interface RunOptions {
  /** What the policy file holds before the run: a token (default), no key, null, or no file. */
  tokenInFile?: "token" | "none" | "null" | "no file";
  status?: GooglePolicy["status"];
  revision?: number;
  account?: string;
  /** Other fields of the policy that is there before the run. */
  prior?: Partial<GooglePolicy>;
  grant?: Record<string, unknown>;
  grantRaw?: string;
  client?: boolean;
  googleOver?: GoogleOver;
  /** The system that the run sees: macOS (default), or one without Time Machine. */
  platform?: NodeJS.Platform;
  tmutil?: Tmutil;
  /** The sync of the policy's write that fails. */
  failSync?: "file" | "folder";
  /** Runs just before the new policy takes its name. */
  atRename?: () => void;
  timeoutMs?: number;
  /** Lines for the other program, before the run. */
  before?: (input: PassThrough) => void;
  /** What the browser does when the address is printed (default: the right code). */
  onOpen?: (url: URL, input: PassThrough) => void;
  outThrows?: (line: string) => boolean;
  receipts?: BrokerReceiptStore;
  /** Runs after the grant that is there is written, before it is read as the before image. */
  afterPolicy?: () => void;
}

type Tmutil = (verb: string, dir: string) => Promise<{ stdout: string }>;

/** Plays the system and the programs that it starts, and notes them; the function undoes both. */
function playSystem(platform: NodeJS.Platform, order: string[], tmutil?: Tmutil): () => void {
  const real = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
  Object.defineProperty(process, "platform", { ...real, value: platform });
  type Done = (err: unknown, result?: { stdout: string }) => void;
  const programs = spyOn(childProcess, "execFile").mockImplementation(((
    file: string,
    args: readonly [string, string],
    _options: unknown,
    done: Done,
  ) => {
    order.push([file, ...args].join(" "));
    const result = tmutil?.(...args) ?? Promise.resolve({ stdout: `[Included]    ${args[1]}\n` });
    result.then((value) => done(null, value), done);
  }) as never);
  return () => {
    programs.mockRestore();
    Object.defineProperty(process, "platform", real);
  };
}

async function run(over: RunOptions = {}) {
  if (over.client !== false) writeOAuthClient(hostRoot);
  writeFileSync(grantPath(), over.grantRaw ?? JSON.stringify(grantRequest(over.grant)));
  if (over.tokenInFile !== "no file") {
    writeGooglePolicy(
      hostRoot,
      basePolicy({
        status: over.status ?? "active",
        revision: over.revision ?? 4,
        account: over.account ?? ACCOUNT,
        ...over.prior,
      }),
      over.tokenInFile === "none"
        ? undefined
        : over.tokenInFile === "null"
          ? null
          : new Secret(OLD_TOKEN),
    );
  }
  over.afterPolicy?.();
  const path = googlePolicyPath(hostRoot, AGENT);
  const before = existsSync(path) ? readFileSync(path) : Buffer.alloc(0);
  const g = google(over.googleOver);
  const input = new PassThrough();
  const lines: string[] = [];
  const order: string[] = [];
  let draws = 0;
  (over.before ?? ((i) => i.write(`${JSON.stringify({ port: PORT })}\n`)))(input);
  const out = (line: string) => {
    lines.push(line);
    order.push("out");
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      parsed = undefined;
    }
    const open = (parsed as { open?: unknown } | undefined)?.open;
    if (typeof open === "string") {
      const url = new URL(open);
      g.setOpen(url);
      (over.onOpen ?? ((u: URL, i: PassThrough) => i.write(answer(u))))(url, input);
    }
    if (over.outThrows?.(line)) throw new Error("output closed");
  };
  const writes = watchWrites(path, over.failSync, over.atRename);
  const undo = playSystem(over.platform ?? "darwin", order, over.tmutil);
  let code: number;
  try {
    code = await runGoogleSignIn({
      hostRoot,
      agent: AGENT,
      grantPath: grantPath(),
      egress: g.egress,
      receipts: over.receipts ?? memoryReceipts().store,
      input,
      out,
      random: (size: number) => {
        draws += 1;
        return Buffer.alloc(size, draws);
      },
      ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
    });
  } finally {
    undo();
    writes.stop();
  }
  const text = lines.join("\n");
  const verifier = Buffer.alloc(32, 1).toString("base64url");
  noSecret(text, verifier, over.googleOver?.access ?? NEW_ACCESS);
  for (const line of lines.slice(0, -1)) expect(Object.keys(JSON.parse(line))).toEqual(["open"]);
  if (code !== 0) {
    const kind = last(lines).unconfirmed === undefined ? "refused" : "unconfirmed";
    expect(Object.keys(last(lines))).toEqual([kind, "now"]);
  }
  return { code, lines, text, google: g, input, before, order, writes: writes.seen, verifier };
}

/** What the other program and the trail must not get, in any run. */
function noSecret(text: string, ...more: string[]): void {
  for (const secret of [OLD_TOKEN, NEW_REFRESH, NEW_ACCESS, CLIENT_SECRET, ...more]) {
    expect(text).not.toContain(secret);
  }
}

const answer = (url: URL) =>
  `${JSON.stringify({ code: CODE_VALUE, state: url.searchParams.get("state") ?? "" })}\n`;

/** The last line as an object. */
const last = (lines: readonly string[]) => JSON.parse(lines.at(-1) ?? "{}");

const refusal = (lines: readonly string[]) => last(lines).refused as string;

/** The end of a refusal once the code was sent to Google. */
const LISTED =
  " Google may list the permission of this sign-in (myaccount.google.com/connections); to remove it there also ends every other grant of bob for that Google account and the same app";
/** What bob says of a policy file that it cannot use. */
const KEEP =
  " Restore the file, or run bob google revoke and remove the file only when that says so.";

const NO_TRAIL =
  "the audit trail cannot be written; nothing was requested from Google, and no credential and no policy was stored";

/** What bob starts to ask Time Machine about the folder, or to take it out. */
const tmutilCall = (verb: string) => `/usr/bin/tmutil ${verb} ${googlePolicyDir(hostRoot, AGENT)}`;

/** A grant that differs from the request in every field but the agent and the account. */
const OTHER_GRANT = {
  operations: ["events.list"],
  calendars: [
    { id: "old@group.calendar.google.com", role: "share", accessRole: "reader", deleted: false },
  ],
  labels: [{ id: "Label_1", name: "Old" }],
  fields: ["summary"],
  limits: { task: { requests: 3 }, daily: { requests: 10, items: 10, decodedBytes: 1024 } },
  lanModelPins: ["192.168.1.99"],
} as unknown as Partial<GooglePolicy>;

const googlePath = (id: string) => `/calendar/v3/users/me/calendarList/${encodeURIComponent(id)}`;

describe("bob#613 — bob google sign-in", () => {
  it("A1 signs-in: the whole address, the last line, one write of the whole file, and no secret on a line", async () => {
    const r = await run({ prior: OTHER_GRANT });
    expect(r.code).toBe(0);
    const url = new URL((JSON.parse(r.lines[0] ?? "{}") as { open: string }).open);
    expect(`${url.origin}${url.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = Object.fromEntries(url.searchParams);
    expect([...url.searchParams.keys()].sort()).toEqual([
      ...["access_type", "client_id", "code_challenge", "code_challenge_method", "login_hint"],
      ...["prompt", "redirect_uri", "response_type", "scope", "state"],
    ]);
    expect(q.client_id).toBe(CLIENT_ID);
    expect(q.redirect_uri).toBe(`http://127.0.0.1:${PORT}`);
    expect(q.response_type).toBe("code");
    expect(q.scope).toBe(SCOPES);
    expect(q.access_type).toBe("offline");
    expect(q.prompt).toBe("consent");
    expect(q.login_hint).toBe(ACCOUNT);
    expect(q.code_challenge_method).toBe("S256");
    expect(q.state).toBe(Buffer.alloc(32, 2).toString("base64url"));
    expect(q.code_challenge).toBe(
      createHash("sha256").update(r.verifier, "ascii").digest("base64url"),
    );
    // The other program reads these lines: the address and the result, and nothing else.
    expect(r.lines).toHaveLength(2);
    expect(last(r.lines)).toEqual({ done: true, account: ACCOUNT, calendars: 2 });
    expect(JSON.parse(readFileSync(googlePolicyPath(hostRoot, AGENT), "utf8"))).toEqual({
      ...grantRequest(),
      version: 4,
      status: "active",
      revision: 5,
      calendars: [
        { id: OWN_CALENDAR, role: "own", accessRole: "owner", deleted: false },
        { id: SHARED_CALENDAR, role: "share", accessRole: "reader", deleted: false },
      ],
      labels: [{ id: USER_LABEL_ID, name: "Receipts" }],
      refreshToken: NEW_REFRESH,
    });
    // One write: the old file until the rename, then the whole new one.
    const written = readFileSync(googlePolicyPath(hostRoot, AGENT), "utf8");
    const old = r.before.toString("utf8");
    expect(r.writes).toEqual([
      { at: "file", file: old, tmp: written },
      { at: "rename", file: old, tmp: written },
      { at: "folder", file: written, tmp: undefined },
    ]);
    expect(r.order).toEqual([tmutilCall("isexcluded"), tmutilCall("addexclusion"), "out", "out"]);
    expect(r.google.paths()).toEqual([
      "token",
      "/gmail/v1/users/me/profile",
      "/gmail/v1/users/me/labels",
      googlePath(OWN_CALENDAR),
      googlePath(SHARED_CALENDAR),
    ]);
    expect(isHeld(googleLifecycleLockPath(hostRoot, AGENT))).toBe(false);
  });

  it("A12 first: without a grant; the folder is out of Time Machine already", async () => {
    const tmutil = async () => ({ stdout: "[Excluded]    x" });
    const r = await run({ tokenInFile: "no file", tmutil });
    expect(r.code, r.text).toBe(0);
    expect(r.order).toEqual([tmutilCall("isexcluded"), "out", "out"]);
    const grant = readGoogleGrant(hostRoot, AGENT);
    expect(grant?.policy).toMatchObject({ status: "active", revision: 1 });
    expect(grant?.refreshToken?.reveal()).toBe(NEW_REFRESH);
    expect(statSync(googlePolicyPath(hostRoot, AGENT)).mode & 0o777).toBe(0o600);
  });

  it("A12 first: the checks are made with the access token of this sign-in", async () => {
    const r = await run({ googleOver: { access: "ya29.another" } });
    expect(r.code, r.text).toBe(0);
  });

  it("A13 elsewhere: a system without Time Machine starts no program", async () => {
    const r = await run({ platform: "linux" });
    expect(r.code, r.text).toBe(0);
    expect(r.order).toEqual(["out", "out"]);
  });

  it("A14 not-written: a new file that the disk did not take is refused, and the old grant stays", async () => {
    const r = await run({ failSync: "file" });
    expect(r.code).toBe(1);
    expect(refusal(r.lines)).toStartWith("an unexpected error");
    expect(String(last(r.lines).now)).toContain("status active, revision 4");
    expect(readFileSync(googlePolicyPath(hostRoot, AGENT)).equals(r.before)).toBe(true);
    expect(existsSync(`${googlePolicyPath(hostRoot, AGENT)}.tmp`)).toBe(false);
  });

  it.each([
    ["in the place of an old one", "token", 5],
    ["that is the first one", "no file", 1],
  ] as const)(
    "A15 unconfirmed: a new grant %s, whose folder the disk did not confirm, is not called refused",
    async (_name, tokenInFile, revision) => {
      const r = await run({ failSync: "folder", tokenInFile });
      expect(r.code).toBe(1);
      expect(last(r.lines)).toEqual({
        unconfirmed:
          "the new sign-in is in place, but the disk did not confirm it; a power cut can undo it",
        now: `policy on disk: status active, revision ${revision} (${googlePolicyPath(hostRoot, AGENT)})`,
      });
      expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(NEW_REFRESH);
      expect(r.writes.map((w) => w.at)).toEqual(["file", "rename", "folder"]);
    },
  );

  /** Holds the policy lock from the last answer before the write on; `then` runs before its end. */
  const holdPolicy = (then: () => void): GoogleOver => ({
    calendar: (id) => {
      if (id === SHARED_CALENDAR) {
        const release = holdLock(join(googlePolicyDir(hostRoot, AGENT), "policy.lock"));
        setTimeout(() => {
          then();
          release();
        }, 200);
      }
      return { json: { id, accessRole: id === OWN_CALENDAR ? "owner" : "reader" } };
    },
  });

  it("A16 locks: the write waits for the policy lock; the lifecycle lock is held from the exchange on, and both at the rename", async () => {
    const lifecycle = googleLifecycleLockPath(hostRoot, AGENT);
    const lock = join(googlePolicyDir(hostRoot, AGENT), "policy.lock");
    const policy = googlePolicyPath(hostRoot, AGENT);
    const held: boolean[] = [];
    let waited: { file: Buffer; tmp: boolean } | undefined;
    const r = await run({
      googleOver: {
        ...holdPolicy(() => {
          waited = { file: readFileSync(policy), tmp: existsSync(`${policy}.tmp`) };
        }),
        onToken: () => held.push(isHeld(lifecycle)),
      },
      atRename: () => held.push(isHeld(lifecycle), isHeld(lock)),
    });
    expect(r.code, r.text).toBe(0);
    expect(held).toEqual([true, true, true]);
    expect(waited).toEqual({ file: r.before, tmp: false });
    expect(readGoogleGrant(hostRoot, AGENT)?.policy.revision).toBe(5);
  });

  it.each([
    ["a higher revision", { revision: 5 }, new Secret("1//other-token")],
    ["a revoke that has begun, with its tokens in the keychain", { status: "revoking" }, undefined],
  ] as const)(
    "A16 locks: a grant that gets %s while the write waits is refused, and that file stays",
    async (_name, over, token) => {
      const path = googlePolicyPath(hostRoot, AGENT);
      let other = Buffer.alloc(0);
      const r = await run({
        googleOver: holdPolicy(() => {
          writeGooglePolicy(hostRoot, basePolicy({ revision: 4, ...over }), token);
          other = readFileSync(path);
        }),
      });
      expect(r.code).toBe(1);
      expect(refusal(r.lines)).toBe(`the grant changed while the sign-in ran.${LISTED}`);
      expect(readFileSync(path).equals(other)).toBe(true);
      expect(other.equals(r.before)).toBe(false);
    },
  );

  // Not on macOS a lock is a file, and nothing is closed at its end.
  it.skipIf(process.platform !== "darwin").each([
    ["policy.lock", undefined, 0, "done"],
    ["policy.lock", "folder", 1, "unconfirmed"],
    ["policy.lock", "file", 1, "refused"],
    ["lifecycle.lock", undefined, 0, "done"],
  ] as const)(
    "A17 close: an error at the end of %s (failed sync: %s) leaves the exit code %i and `%s`",
    async (name, failSync, code, kind) => {
      const lock = join(googlePolicyDir(hostRoot, AGENT), name);
      let undo = () => {};
      const r = await run({
        ...(failSync === undefined ? {} : { failSync }),
        googleOver: {
          onToken: () => {
            undo = failClose(lock);
          },
        },
      }).finally(() => undo());
      expect([r.code, Object.keys(last(r.lines))[0]]).toEqual([code, kind]);
      const token = readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal();
      expect(token).toBe(kind === "refused" ? OLD_TOKEN : NEW_REFRESH);
      expect(isHeld(lock)).toBe(false);
    },
  );

  it("A18 unusable: a policy file that cannot be read, or is of an old version, is to be kept until revoke says so", async () => {
    const path = googlePolicyPath(hostRoot, AGENT);
    for (const [spoil, problem] of [
      [
        () => {
          rmSync(path);
          symlinkSync(path, path);
        },
        `bob: the Google policy for "${AGENT}" at ${path} is unreadable; refusing.`,
      ],
      [
        () => writeFileSync(path, JSON.stringify({ ...basePolicy(), version: 3 })),
        `bob: the Google policy for "${AGENT}" at ${path} is malformed (policy version 3 is no longer supported; once this file may be removed, bob google setup can write a new one on macOS with a usable login keychain); refusing.`,
      ],
    ] as const) {
      // The file is spoiled once the run has read it as its before image.
      const r = await run({
        before: (input) => {
          spoil();
          input.write(`${JSON.stringify({ port: PORT })}\n`);
        },
      });
      expect(r.lines).toHaveLength(1);
      expect(refusal(r.lines)).toBe(`${problem}${KEEP}`);
      expect(r.google.seen).toEqual([]);
      rmSync(path);
    }
  });

  it("A18 unusable: the same when the file is damaged while the code is exchanged", async () => {
    const path = googlePolicyPath(hostRoot, AGENT);
    const r = await run({ googleOver: { onToken: () => writeFileSync(path, "{") } });
    expect(r.code).toBe(1);
    expect(refusal(r.lines)).toBe(
      `bob: the Google policy for "${AGENT}" at ${path} is not JSON; refusing.${KEEP}${LISTED}`,
    );
    expect(readFileSync(path, "utf8")).toBe("{");
  });

  it("A19 link: a policy file that is a link to its temporary file is not cleared by a refusal", async () => {
    const path = googlePolicyPath(hostRoot, AGENT);
    const r = await run({
      afterPolicy: () => {
        renameSync(path, `${path}.tmp`);
        symlinkSync(`${path}.tmp`, path);
      },
      onOpen: (_u, i) => i.write(`${JSON.stringify({ code: CODE_VALUE, state: "wrong" })}\n`),
    });
    expect(r.code).toBe(1);
    expect(last(r.lines).now).toContain(`${path} is a link to ${path}.tmp`);
    expect(readFileSync(path).equals(r.before)).toBe(true);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(OLD_TOKEN);
  });

  it.each([
    ["active", "token", 604_799, 7],
    ["active", "token", 129_600, 2],
    ["revoked", "null", 86_400, 1],
  ] as const)(
    "A2 replaces: a %s grant of an earlier sign-in",
    async (status, tokenInFile, refreshExpiresIn, days) => {
      const r = await run({ status, tokenInFile, googleOver: { refreshExpiresIn } });
      expect(r.code, r.text).toBe(0);
      expect(last(r.lines)).toEqual({ done: true, account: ACCOUNT, calendars: 2, days });
      const grant = readGoogleGrant(hostRoot, AGENT);
      expect(grant?.policy.status).toBe("active");
      expect(grant?.policy.revision).toBe(5);
      expect(grant?.refreshToken?.reveal()).toBe(NEW_REFRESH);
      expect(r.google.seen.some((s) => s.url === REVOKE_URL)).toBe(false);
    },
  );

  it.each([
    ["from bob google setup", { tokenInFile: "none" }],
    ["for another account", { tokenInFile: "null", account: "other-a@example.com" }],
  ] as const)("A2 replaces: a revoked grant %s", async (_name, over) => {
    const r = await run({ ...over, status: "revoked" });
    expect(r.code, r.text).toBe(0);
    const grant = readGoogleGrant(hostRoot, AGENT);
    expect([grant?.policy.status, grant?.policy.revision]).toEqual(["active", 5]);
    expect(grant?.policy.account).toBe(ACCOUNT);
    expect(grant?.refreshToken?.reveal()).toBe(NEW_REFRESH);
  });

  const KEEPS: ReadonlyArray<readonly [string, RunOptions, string]> = [
    [
      "the box for calendars",
      { googleOver: { scope: MAIL_SCOPE } },
      "Google's answer did not confirm permission to read calendars; sign in again and tick both boxes",
    ],
    [
      "the box for mail",
      { googleOver: { scope: CALENDAR_SCOPE } },
      "Google's answer did not confirm permission to read mail; sign in again and tick both boxes",
    ],
    [
      "no scope",
      { googleOver: { scope: null } },
      "Google's answer did not confirm permission to read mail and calendars; sign in again and tick both boxes",
    ],
    [
      "a third scope",
      { googleOver: { scope: `${SCOPES} https://www.googleapis.com/auth/drive.readonly` } },
      "Google gave more than the two permissions to read",
    ],
    [
      "no refresh token",
      { googleOver: { refresh: null } },
      "Google did not return both usable tokens (TOKEN_RESPONSE_INCOMPLETE)",
    ],
    [
      "no access token",
      { googleOver: { access: null } },
      "Google did not return both usable tokens (TOKEN_RESPONSE_INCOMPLETE)",
    ],
    [
      "an access token with a space",
      { googleOver: { access: "ya29 new" } },
      "Google did not return both usable tokens (TOKEN_RESPONSE_INCOMPLETE)",
    ],
    [
      "400 for the code",
      { googleOver: { tokenStatus: 400 } },
      "GOOGLE_TOKEN_FAILED: the Google token request failed or returned no usable access token",
    ],
    [
      "another account",
      { googleOver: { account: "other-a@example.com" } },
      "the signed-in Google account is not the grant's account",
    ],
    [
      "a label that is not there",
      {
        googleOver: {
          labels: () => ({
            json: { labels: [{ id: "INBOX", name: "INBOX", type: "system" }] },
          }),
        },
      },
      `the grant's label "Receipts" is not one user label of the account (LABEL_NOT_FOUND)`,
    ],
    [
      "a calendar that is not there",
      {
        googleOver: {
          calendar: (id) =>
            id === SHARED_CALENDAR
              ? { status: 404, json: { error: { code: 404 } } }
              : { json: { id, accessRole: "owner" } },
        },
      },
      "the calendarList.get probe for grant calendar 2 failed (UPSTREAM_FAILED)",
    ],
  ];

  it.each(KEEPS)("A3 keeps: %s", async (_name, over, expected) => {
    const r = await run(over);
    expect(r.code).toBe(1);
    expect(r.lines).toHaveLength(2);
    expect(refusal(r.lines)).toContain(expected);
    expect(refusal(r.lines)).toEndWith(`.${LISTED}`);
    expect(refusal(r.lines)).not.toContain("..");
    expect(String(last(r.lines).now)).toContain("revision 4");
    expect(readFileSync(googlePolicyPath(hostRoot, AGENT)).equals(r.before)).toBe(true);
    expect(r.writes).toEqual([]);
    expect(r.google.seen.some((s) => s.url === REVOKE_URL)).toBe(false);
    expect(isHeld(googleLifecycleLockPath(hostRoot, AGENT))).toBe(false);
  });

  const noOperations = grantRequest();
  delete noOperations.operations;

  const BEFORE: ReadonlyArray<readonly [string, RunOptions, string]> = [
    [
      "the tokens are in the keychain",
      { tokenInFile: "none" },
      "the agent's Google grant uses keychain storage; run bob google revoke first",
    ],
    [
      "a revoke of such a grant that has begun",
      { tokenInFile: "none", status: "revoking" },
      "the agent's Google grant is revoking; finish it with bob google revoke first",
    ],
    [
      "an unfinished revoke",
      { status: "revoking" },
      "the agent's Google grant is revoking; finish it with bob google revoke first",
    ],
    [
      "a grant for another account",
      { account: "other-a@example.com" },
      "the agent's Google grant is for another Google account than the grant request; run bob google revoke first",
    ],
    [
      "a damaged file",
      {
        afterPolicy: () => {
          writeFileSync(googlePolicyPath(hostRoot, AGENT), "{");
        },
      },
      `is not JSON; refusing.${KEEP}`,
    ],
    [
      "no client file",
      { client: false },
      "GOOGLE_CLIENT_INVALID: the OAuth client file is missing or invalid",
    ],
    [
      "HTTPS_PROXY set",
      { googleOver: { proxy: { HTTPS_PROXY: "http://proxy.example:3128" } } },
      "GOOGLE_TRANSPORT_PROXY_REFUSED: a proxy variable",
    ],
    [
      "a grant request without operations",
      { grantRaw: JSON.stringify(noOperations) },
      'the grant request is missing "operations"',
    ],
    [
      "a folder that stays in Time Machine",
      {
        tmutil: async (verb, dir) => {
          if (verb === "addexclusion") throw new Error("no");
          return { stdout: `[Included]    ${dir}` };
        },
      },
      "the folder of the grant could not be taken out of Time Machine",
    ],
    [
      "a held lifecycle lock",
      {
        before: () => {
          holdLock(googleLifecycleLockPath(hostRoot, AGENT));
        },
      },
      "lifecycle.lock",
    ],
  ];

  it.each(BEFORE)("A4 before-the-consent: %s", async (_name, over, expected) => {
    const r = await run(over);
    expect(r.code).toBe(1);
    expect(r.lines).toHaveLength(1);
    expect(refusal(r.lines)).toContain(expected);
    expect(refusal(r.lines)).not.toContain("Google may list the permission");
    expect(r.google.seen).toEqual([]);
    expect(readFileSync(googlePolicyPath(hostRoot, AGENT)).equals(r.before)).toBe(true);
    expect(String(last(r.lines).now)).toContain("policy on disk");
  });

  type Lines = Pick<RunOptions, "before" | "onOpen" | "timeoutMs">;
  const LINES: ReadonlyArray<readonly [string, Lines, string]> = [
    [
      "a port as text",
      { before: (i) => i.write('{"port":"51234"}\n') },
      "the first line of the other program has no valid port",
    ],
    ...[0, 1.5, -1, 65_536].map(
      (port) =>
        [
          `the port ${port}`,
          { before: (i: PassThrough) => i.write(`${JSON.stringify({ port })}\n`) },
          "the first line of the other program has no valid port",
        ] as const,
    ),
    [
      "no JSON",
      { before: (i) => i.write("not json\n") },
      "a line of the other program is not a JSON object",
    ],
    [
      "9000 characters without an end",
      {
        before: (i) => {
          i.write(`${JSON.stringify({ port: PORT })}\n`);
          i.write("x".repeat(9000));
        },
        // Nothing more comes: the length ends it, not the time.
        onOpen: () => {},
        timeoutMs: 5_000,
      },
      "the input from the other program ended, failed or exceeded the line limit",
    ],
    [
      "one line of more than 9000 characters",
      { before: (i) => i.write(`${JSON.stringify({ port: PORT, more: "x".repeat(9000) })}\n`) },
      "the input from the other program ended, failed or exceeded the line limit",
    ],
    [
      "the end before the port",
      { before: (i) => i.end() },
      "the input from the other program ended, failed or exceeded the line limit",
    ],
    [
      "the end before the code",
      { onOpen: (_u, i) => i.end() },
      "the input from the other program ended, failed or exceeded the line limit",
    ],
    [
      "the right answer in a line of more than 9000 characters",
      { onOpen: (u, i) => i.write(`${" ".repeat(9000)}${answer(u)}`) },
      "the input from the other program ended, failed or exceeded the line limit",
    ],
    ["no answer", { onOpen: () => {}, timeoutMs: 50 }, "no answer from Google arrived in time"],
    [
      "two lines, each in time, that together are late",
      {
        before: (i) => void setTimeout(() => i.write(`${JSON.stringify({ port: PORT })}\n`), 180),
        onOpen: (u, i) => void setTimeout(() => i.write(answer(u)), 180),
        timeoutMs: 300,
      },
      "no answer from Google arrived in time",
    ],
    [
      "error",
      { onOpen: (_u, i) => i.write(`${JSON.stringify({ error: "access_denied" })}\n`) },
      "the other program reported an error of the consent at Google",
    ],
    [
      "an error that is no refusal",
      { onOpen: (_u, i) => i.write(`${JSON.stringify({ error: "server_error" })}\n`) },
      "the other program reported an error of the consent at Google",
    ],
    [
      "another state",
      { onOpen: (_u, i) => i.write(`${JSON.stringify({ code: CODE_VALUE, state: "wrong" })}\n`) },
      "the answer does not belong to this sign-in; no code was used",
    ],
    [
      "a state with one other character",
      {
        onOpen: (u, i) => {
          const state = u.searchParams.get("state") ?? "";
          const other = `${state[0] === "A" ? "B" : "A"}${state.slice(1)}`;
          i.write(`${JSON.stringify({ code: CODE_VALUE, state: other })}\n`);
        },
      },
      "the answer does not belong to this sign-in; no code was used",
    ],
    [
      "an error with the right code and state",
      {
        onOpen: (u, i) =>
          i.write(`${JSON.stringify({ ...JSON.parse(answer(u)), error: "access_denied" })}\n`),
      },
      "the other program reported an error of the consent at Google",
    ],
    [
      "no state",
      { onOpen: (_u, i) => i.write(`${JSON.stringify({ code: CODE_VALUE })}\n`) },
      "the answer does not belong to this sign-in; no code was used",
    ],
    [
      "a code with a space",
      {
        onOpen: (u, i) =>
          i.write(`${JSON.stringify({ code: "a b", state: u.searchParams.get("state") })}\n`),
      },
      "the answer has no valid code",
    ],
  ];

  it.each(LINES)("A5 lines: %s", async (_name, over, expected) => {
    const r = await run(over);
    expect(r.code).toBe(1);
    expect(refusal(r.lines)).toContain(expected);
    expect(r.google.seen).toEqual([]);
    expect(readFileSync(googlePolicyPath(hostRoot, AGENT)).equals(r.before)).toBe(true);
  });

  it("A6 changed: a grant that changes while the code is exchanged is refused, and that file stays", async () => {
    const r = await run({
      googleOver: {
        onToken: () => {
          writeGooglePolicy(
            hostRoot,
            basePolicy({ status: "revoking", revision: 5 }),
            new Secret(NEW_REFRESH),
          );
        },
      },
    });
    expect(r.code).toBe(1);
    expect(refusal(r.lines)).toBe(`the grant changed while the sign-in ran.${LISTED}`);
    const grant = readGoogleGrant(hostRoot, AGENT);
    expect(grant?.policy.status).toBe("revoking");
    expect(grant?.policy.revision).toBe(5);
    expect(grant?.refreshToken?.reveal()).toBe(NEW_REFRESH);
  });

  it("A7 cut-after-the-code: output that throws at each line does not stop the sign-in", async () => {
    const r = await run({
      onOpen: (u, i) => {
        i.write(answer(u));
        i.end();
      },
      outThrows: () => true,
    });
    expect(r.code).toBe(0);
    expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(NEW_REFRESH);
  });

  /** The PKCE verifier: the first draw of the runs here. */
  const VERIFIER = Buffer.alloc(32, 1).toString("base64url");

  /** The whole command, with a real audit trail; `over` is what Google answers. */
  async function command(over: GoogleOver = {}) {
    writeOAuthClient(hostRoot);
    writeFileSync(grantPath(), JSON.stringify(grantRequest()));
    writeGooglePolicy(hostRoot, basePolicy({ revision: 4 }), new Secret(OLD_TOKEN));
    const g = google(over);
    const input = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    input.write(`${JSON.stringify({ port: PORT })}\n`);
    let draws = 0;
    const undo = playSystem("darwin", []);
    // What goes past `io` to the terminal is an error line, too.
    const past = [
      ...(["log", "warn", "error"] as const).map((name) =>
        spyOn(console, name).mockImplementation((...args) => void err.push(inspect(args))),
      ),
      ...[process.stdout, process.stderr].map((stream) =>
        spyOn(stream, "write").mockImplementation((text) => {
          err.push(String(text));
          return true;
        }),
      ),
    ];
    const code = await runGoogleCommand(
      ["sign-in"],
      { agent: AGENT, grant: grantPath() },
      {
        hostRoot,
        egress: g.egress,
        keychain: async () => {
          throw new Error("the keychain must not be opened");
        },
        out: (line) => {
          out.push(line);
          const open = (JSON.parse(line) as { open?: string }).open;
          if (typeof open === "string") {
            const url = new URL(open);
            g.setOpen(url);
            input.write(answer(url));
          }
        },
        err: (line) => err.push(line),
        input,
        signIn: { random: (size) => Buffer.alloc(size, ++draws) },
      },
    ).finally(() => {
      undo();
      for (const spy of past) spy.mockRestore();
    });
    const file = auditTrail(AGENT).files.at(-1);
    const lines = (file?.lines ?? []).filter((l) => l.k !== "start");
    const trail = readFileSync(file?.path ?? "", "utf8");
    noSecret([...out, ...err, trail].join("\n"), CODE_VALUE, VERIFIER);
    return { code, out, err, lines, trail };
  }

  it("A8 trail: one setup turn with four reads, no address in it, and the token only in policy.json", async () => {
    const { code, out, err, lines, trail: text } = await command();
    expect(code, out.join("\n")).toBe(0);
    expect(err).toEqual([]);
    expect(lines[0]).toMatchObject({ k: "turn", org: "setup" });
    expect(lines.filter((l) => l.k === "read").map((l) => l.op)).toEqual([
      "users.getProfile",
      "users.labels.list",
      "calendarList.get",
      "calendarList.get",
    ]);
    expect(lines.at(-1)).toMatchObject({ k: "turn.end", res: "ok" });
    expect(text).not.toContain(ACCOUNT);
    expect(text).not.toContain(OWN_CALENDAR);
    expect(text).not.toContain("Receipts");
    expect(text).not.toContain(USER_LABEL_ID);
    const stateRoot = process.env.BOB_STATE_DIR ?? join(hostRoot, "state");
    const holders = [hostRoot, stateRoot]
      .flatMap((root) =>
        (readdirSync(root, { recursive: true }) as string[]).map((f) => join(root, f)),
      )
      .filter((path) => {
        try {
          return readFileSync(path, "utf8").includes(NEW_REFRESH);
        } catch {
          return false;
        }
      });
    expect(holders).toEqual([googlePolicyPath(hostRoot, AGENT)]);
  });

  it.each([
    ["one permission", { scope: MAIL_SCOPE }],
    ["another account", { account: "other-a@example.com" }],
    ["no refresh token", { refresh: null }],
  ] as const)(
    "A20 no-secret: a sign-in that is refused after the code (%s) leaves no secret on a line, in the errors or in the trail",
    async (_name, over) => {
      const r = await command(over);
      expect(r.code).toBe(1);
      expect(refusal(r.out)).toEndWith(LISTED);
      expect(r.err).toEqual([]);
      expect(r.lines[0]).toMatchObject({ k: "turn", org: "setup" });
      expect(r.lines.at(-1)).toMatchObject({ k: "turn.end", res: "failed" });
      expect(readGoogleGrant(hostRoot, AGENT)?.refreshToken?.reveal()).toBe(OLD_TOKEN);
    },
  );

  it("A9 no-trail: a trail that cannot take the turn prints one refused line and asks nothing", async () => {
    writeOAuthClient(hostRoot);
    writeFileSync(grantPath(), JSON.stringify(grantRequest()));
    const trail = spyOn(record, "openTrail").mockImplementation(
      (opts) => new record.TrailRecorder({ ...opts, write: () => 0 }),
    );
    try {
      const g = google();
      const out: string[] = [];
      const code = await runGoogleCommand(
        ["sign-in"],
        { agent: AGENT, grant: grantPath() },
        {
          hostRoot,
          egress: g.egress,
          keychain: async () => {
            throw new Error("not opened");
          },
          out: (line) => out.push(line),
          err: () => {},
          input: new PassThrough(),
        },
      );
      expect(code).toBe(1);
      expect(out).toEqual([JSON.stringify({ refused: NO_TRAIL })]);
      expect(g.seen).toEqual([]);
    } finally {
      trail.mockRestore();
    }
  });

  it("A10 usage: a missing --grant and an unknown flag exit 2, writing nothing", async () => {
    const g = google();
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      hostRoot,
      egress: g.egress,
      keychain: async () => memoryKeychain().store,
      out: (line: string) => out.push(line),
      err: (line: string) => err.push(line),
      input: new PassThrough(),
    };
    expect(await runGoogleCommand(["sign-in"], { agent: AGENT }, io)).toBe(2);
    expect(err.join("\n")).toContain("bob google sign-in: missing --grant <file>");
    expect(
      await runGoogleCommand(["sign-in"], { agent: AGENT, grant: grantPath(), port: "1" }, io),
    ).toBe(2);
    expect(err.join("\n")).toContain("unexpected argument --port");
    expect(out).toEqual([]);
    expect(g.seen).toEqual([]);
    expect(existsSync(googlePolicyPath(hostRoot, AGENT))).toBe(false);
  });

  it("A11 built: the built command prints the address, and a killed one leaves its lock file; the next reads its port and refuses when its input ends", async () => {
    const CLI = join(import.meta.dir, "..", "..", "dist", "cli.js");
    expect(existsSync(CLI), `${CLI} is missing: run bun run build`).toBe(true);
    const home = join(hostRoot, "home");
    const root = join(home, ".bob", "host");
    mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
    mkdirSync(join(home, "state"), { recursive: true, mode: 0o700 });
    writeOAuthClient(root);
    const gp = join(home, "grant-request.json");
    writeFileSync(gp, JSON.stringify(grantRequest()));
    const env = {
      ...process.env,
      HOME: home,
      TMPDIR: join(home, "tmp"),
      BOB_STATE_DIR: join(home, "state"),
    };
    const child = () => {
      const c = spawn(
        process.execPath,
        [CLI, "google", "sign-in", "--agent", AGENT, "--grant", gp],
        { env, stdio: ["pipe", "pipe", "pipe"] },
      );
      children.push(c);
      const lines: string[] = [];
      let stderr = "";
      createInterface({ input: c.stdout }).on("line", (line) => lines.push(line));
      c.stderr.setEncoding("utf8");
      c.stderr.on("data", (d: string) => {
        stderr += d;
      });
      const exited = new Promise<number | null>((resolve) => {
        c.on("exit", (code) => resolve(code));
      });
      return { c, lines, exited, stderr: () => stderr };
    };

    const first = child();
    first.c.stdin.write(`${JSON.stringify({ port: PORT })}\n`);
    await waitFor(() => first.lines.length >= 1, `the address (${first.stderr()})`);
    expect(JSON.parse(first.lines[0] ?? "{}").open).toContain("accounts.google.com");
    first.c.kill("SIGKILL");
    await first.exited;
    const dir = googlePolicyDir(root, AGENT);
    expect(readdirSync(dir).sort()).toEqual(["lifecycle.lock"]);
    if (process.platform !== "darwin") rmSync(join(dir, "lifecycle.lock"));

    const second = child();
    second.c.stdin.write(`${JSON.stringify({ port: PORT })}\n`);
    second.c.stdin.end();
    expect(await second.exited).toBe(1);
    expect(second.lines).toHaveLength(2);
    expect(JSON.parse(second.lines[0] ?? "{}").open).toContain("accounts.google.com");
    expect(String(JSON.parse(second.lines[1] ?? "{}").refused)).toContain(
      "the input from the other program ended, failed or exceeded the line limit",
    );
    expect(second.stderr()).toBe("");
    expect(existsSync(googlePolicyPath(root, AGENT))).toBe(false);
  }, 120_000);
});

/** A first `tmutil addexclusion` can take more than ten seconds, and the address comes after it. */
async function waitFor(pred: () => boolean, what: string, ms = 60_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out: ${what}`);
}
