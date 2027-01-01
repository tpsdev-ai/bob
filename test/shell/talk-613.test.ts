// bob#613: `bob talk`. The questions are typed into a real terminal that Bun opens, and the
// built command answers under Node. The model server and Google are stand-ins on this machine.

import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  admittedDispatch,
  closeGoogleGrant,
  openGoogleGrant,
} from "../../src/shell/google-broker/core.js";
import { googleClientPath } from "../../src/shell/google-broker/credentials.js";
import { GrantJournal } from "../../src/shell/google-broker/journal.js";
import { Secret } from "../../src/shell/google-broker/keychain.js";
import {
  googlePolicyPath,
  readGooglePolicy,
  writeGooglePolicy,
} from "../../src/shell/google-broker/policy.js";
import { NO_ANSWER_LINE } from "../../src/shell/private-answers.js";
import { terminalText } from "../../src/shell/talk.js";
import { auditTrail } from "../../src/shell/trail/audit.js";
import { approvedOrigin, originLabel, type TurnOrigin } from "../../src/shell/turn-origin.js";
import { createBoundAdmission } from "./bound-admission.js";
import * as fake from "./google-fake-478.js";
import { terminal, until, WAIT_MS } from "./terminal-613.js";

const { AGENT } = fake;
const HARNESS = fileURLToPath(new URL("../fixtures/talk/talk-harness.mjs", import.meta.url));
const MODEL_PROGRAM = fileURLToPath(new URL("../fixtures/talk/model-program.mjs", import.meta.url));
const BOB = fileURLToPath(new URL("../../bin/bob", import.meta.url));
const COMMAND = ["node", BOB, "talk", AGENT, "--agents-root", "agents"];
const PERSONAL = "owner-a@example.com";
const YAML = `agent:
  role: coder
provider:
  name: ollama
  model: other
tools:
  allow:
    - read
private_answers:
  model: local-a
  context_window: 16384
  time_zone: America/Chicago
  calendars:
    personal: ${PERSONAL}
`;
const TALK = { kind: "talk" } as const;
const PROMPT = "\u001B[1G\u001B[0J> \u001B[3G";
/** What stands around an answer, and the prompt after it. */
const [SHOW, SHOWN] = ["\r\u001B[J\u001B[?7l", `\u001B[?7h${PROMPT}`];
const LIMIT = 90_000;
const onMac = it.skipIf(process.platform !== "darwin");

/** What the owner can do without access; the first words are on one row of the terminal. */
const NO_ACCESS = "bob needs a sign-in at Google for";
const REMEDY = `${NO_ACCESS} the mail and calendars of ${AGENT}: "bob talk --ssh <login>" on your own computer, or "bob google setup" on the agent's.`;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Message = { role: string; content: string; tool_call_id?: string };
type Body = { model: string; messages: Message[] };
type Said = { text?: string; calls?: Array<[string, unknown]> };
const DAY = { start: "2026-12-23T00:00:00", end: "2026-12-24T00:00:00" };
const LOOKUP: Said = { calls: [["calendar_events", DAY]] };
/** Whether the question has a lookup's result: what bob hands over of earlier questions is none. */
const lookedUp = ({ messages }: Body) =>
  messages.some((m) => m.role === "tool" && m.tool_call_id !== "earlier_in_this_talk");
const asked = ({ messages }: Body) => messages.find(({ role }) => role === "user")?.content;
const echo = (body: Body): Said => (lookedUp(body) ? { text: `re: ${asked(body)}` } : LOOKUP);
const says = (text: string) => (body: Body) => (lookedUp(body) ? { text } : LOOKUP);
const forever = () => new Promise<never>(() => {});

/**
 * A model server that holds `local-a`. The name can stand for a model on another host, but not
 * with the suffix `:local`. Two suffixes `:local` are an error, and a name it does not have is
 * not found. Ollama 0.18.0 and 0.40.26 answer these cases with the same status.
 */
function modelServer(say: (body: Body) => Said | Promise<Said>, remote: boolean) {
  const requests: Body[] = [];
  const forwarded: Body[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 120,
    async fetch(request) {
      const body = (await request.json()) as Body;
      const [, name, suffix] = /^(.*?)(:local)?$/i.exec(body.model) ?? [];
      const refuse = (status: number) => Response.json({ error: { message: "no" } }, { status });
      if (/:local$/i.test(name ?? "")) return refuse(400);
      if (name !== "local-a" || (remote && suffix)) return refuse(404);
      (remote ? forwarded : requests).push(body);
      const { text = "", calls } = await say(body);
      const tool_calls = calls?.map(([tool, args], index) => {
        const call = { name: tool, arguments: JSON.stringify(args) };
        return { index, id: `call_${index}`, type: "function", function: call };
      });
      const finish_reason = calls ? "tool_calls" : "stop";
      const choice = { index: 0, delta: { content: text, tool_calls }, finish_reason };
      const chunk = JSON.stringify({ id: "1", choices: [choice] });
      const headers = { "content-type": "text/event-stream" };
      return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers });
    },
  });
  cleanups.push(() => server.stop(true));
  return { port: server.port, requests, forwarded };
}

/** What the harness can be told. */
interface Settings {
  idleMs?: number;
  turnMs?: number;
  title?: string;
  mails?: fake.Mail[];
  /** How long Google takes for each answer. */
  googleMs?: number;
  /** What is wrong with bob's Google token. */
  badToken?: string;
  /** The talk's own model program, a stand-in that behaves so. */
  program?:
    | "answers"
    | "late"
    | "never ready"
    | "no model"
    | "dies"
    | "ready and gone"
    | "missing"
    | "stubborn"
    | "too long"
    | "no file left";
  /** The program is started while the talk can open no more files. */
  noFileLeft?: boolean;
  /** Google answers for a token only when the test writes the file `token-go`. */
  tokenHeld?: boolean;
}
interface Setup extends Settings {
  say?: (body: Body) => Said | Promise<Said>;
  /** The model's name stands for a model on another host. */
  remote?: boolean;
  policy?: object;
  /** The refresh token in the grant's own file; `null` writes that field as null. */
  token?: string | null;
  /** The model's name and context window in bob.yaml. */
  model?: string;
  contextWindow?: number;
}

/** An agent with a grant, and a way to open talks with it. */
function setUp({
  say = echo,
  remote = false,
  policy: over = {},
  token,
  program,
  model: name = "local-a",
  contextWindow = 16384,
  ...settings
}: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), "bob-613-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["home", "tmp", `agents/${AGENT}/work`]) {
    mkdirSync(join(root, name), { recursive: true });
  }
  const paths = { program: join(root, "program"), model_file: join(root, "model.gguf") };
  // Too long for the arguments of a program: its start fails at once, with E2BIG.
  if (program === "too long") paths.program = `/${"a".repeat(3_000_000)}`;
  const own = program && `  server: ${JSON.stringify(paths)}\n`;
  const yaml = YAML.replace("model: local-a", `model: ${name}`).replace(
    "16384",
    `${contextWindow}`,
  );
  writeFileSync(join(root, "agents", AGENT, "bob.yaml"), `${yaml}${own ?? ""}`);
  if (program !== undefined && program !== "missing" && program !== "too long") {
    const command = [Bun.which("node"), MODEL_PROGRAM, root, program];
    writeFileSync(paths.program, `#!/bin/sh\nexec '${command.join("' '")}' "$@"\n`);
    chmodSync(paths.program, 0o755);
  }
  const hostRoot = join(root, "host");
  const calendars = [{ id: PERSONAL, role: "share", accessRole: "reader", deleted: false }];
  const operations = ["events.list", "events.get"];
  const policy = fake.basePolicy({ operations, calendars, ...over });
  writeGooglePolicy(
    hostRoot,
    policy,
    token === undefined ? undefined : token === null ? null : new Secret(token),
  );
  fake.writeOAuthClient(hostRoot);
  const model = modelServer(say, remote);
  const open = (more: Settings = {}, command = ["node", HARNESS]) => {
    const shared = { root, port: model.port, title: "dentist", mails: [] };
    const env = {
      PATH: process.env.PATH ?? "",
      HOME: join(root, "home"),
      TMPDIR: join(root, "tmp"),
      TERM: "xterm",
      NODE_NO_WARNINGS: "1",
      LLAMA_ARG_LOG_FILE: join(root, "log-of-questions"),
      BOB_TALK_TEST: JSON.stringify({ ...shared, ...settings, ...more }),
    };
    return terminal(cleanups, command, env, root);
  };
  /** Opens a talk, asks one question and leaves. */
  const answers = async () => {
    const talk = open();
    talk.type("again\r");
    await talk.shows("re: again");
    talk.type("exit\r");
    expect(await talk.ends()).toBe(0);
  };
  const journal = join(hostRoot, "google", AGENT, "journal");
  return { root, hostRoot, policy, open, answers, journal, ...model };
}
type Agent = ReturnType<typeof setUp>;
type Talk = ReturnType<typeof terminal>;
/** What the harness has seen, once the talk has ended: the questions' tokens, and Google's requests. */
const seenBy = (t: Agent) => JSON.parse(readFileSync(join(t.root, "seen.json"), "utf8"));
const change = (t: Agent, over: object) =>
  writeGooglePolicy(t.hostRoot, { ...t.policy, ...over } as typeof t.policy);

describe("bob talk: questions and answers (bob#613)", () => {
  it(
    "two-questions: questions are answered without a running agent, and the second comes with the first",
    async () => {
      const t = setUp();
      const talk = t.open();
      await talk.shows(PROMPT);
      const { stdout } = Bun.spawnSync(["node", BOB, "--version"]);
      const version = /^Running (bob [^,]+),/.exec(stdout.toString())?.[1];
      expect(talk.screen()).toStartWith(
        `Private talk with agent-a (${version}). bob saves no question and no answer. It remembers the last three until the talk ends. "exit" ends the talk.\r\n`,
      );
      talk.type("\r");
      talk.type("first question\r");
      await talk.shows(`${SHOW}  re: first question\r\n${SHOWN}`);
      talk.type("second question\r");
      await talk.shows(`${SHOW}  re: second question\r\n${SHOWN}`);
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      const [one, two] = ["first question", "second question"];
      expect(t.requests.map(asked)).toEqual([one, one, two, two]);
      const given = (n: number) => JSON.stringify(t.requests[n]?.messages);
      expect([0, 2].map((n) => given(n).includes("re: first question"))).toEqual([false, true]);
      const home = join(t.root, "home");
      const read = auditTrail(AGENT, home);
      expect(read.findings).toHaveLength(0);
      expect(read.files).toHaveLength(1);
      const { path, lines: all } = read.files[0];
      // How often a connection is used again is the client's affair; they all go to the server.
      const lines = all.filter((l) => l.k !== "conn" && l.k !== "conn.end");
      const places = all.filter((l) => l.k === "conn").map((l) => l.host);
      expect(new Set(places)).toEqual(new Set(["127.0.0.1"]));
      expect(path.startsWith(`${join(home, ".bob", "trail", AGENT)}${sep}`)).toBe(true);
      // The model is asked twice for each question, with one lookup between.
      const call = ["model", "req", "model.end"];
      const calls = [...call, "tool", "tool.end", ...call];
      const question = ["turn", ...calls, "turn.end"];
      expect(lines.map((l) => l.k)).toEqual(["start", ...question, ...question, "stop"]);
      for (const turn of [lines[1], lines[11]]) {
        const own = lines.filter((l) => l.turn === turn.n);
        expect([turn.org, ...own.map((l) => l.k)]).toEqual(["talk", ...calls, "turn.end"]);
        expect(own.filter((l) => l.res !== undefined).map((l) => l.res)).toEqual([
          "ok",
          "ok",
          "ok",
          "ok",
        ]);
      }
      expect(lines[21].rc).toBe(0);
      const raw = readFileSync(path, "utf8");
      expect(raw).not.toContain(one);
      expect(raw).not.toContain(two);
    },
    LIMIT,
  );

  it(
    "local-only: a model name that stands for a model on another host gives no answer",
    async () => {
      const t = setUp({ remote: true });
      const talk = t.open();
      talk.type("what is on tomorrow?\r");
      await talk.shows(`${NO_ANSWER_LINE}\r\n`);
      await talk.shows("(model error)");
      expect(t.forwarded).toEqual([]);
    },
    LIMIT,
  );

  it(
    "nothing-saved: with a program of the talk's own, no file holds a word of the question, the calendar or the answer",
    async () => {
      const t = setUp({ program: "answers", title: "mark-title" });
      const talk = t.open();
      // The second question comes with the first and its answer.
      talk.type("mark-question\r");
      await talk.shows("own: mark-question");
      talk.type("mark-second\r");
      await talk.shows("own: mark-second, after mark-question");
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      const files = (readdirSync(t.root, { recursive: true }) as string[])
        .map((file) => join(t.root, file))
        .filter((file) => statSync(file).isFile());
      expect(files).toContain(join(t.root, "program-asked"));
      for (const file of files) expect(readFileSync(file, "utf8")).not.toMatch(/mark-/);
    },
    LIMIT,
  );

  it(
    "nothing-saved: no file holds a word of the question, the mail or the answer",
    async () => {
      const marks = ["mark-question", "mark-title", "mark-mail", "mark-answer", "mark-second"];
      const [question = "", title = "", mail = "", text = "", second = ""] = marks;
      const t = setUp({
        title,
        mails: [{ id: "m1", subject: mail, text: mail }],
        policy: { operations: ["events.list", "events.get", "messages.list", "messages.get"] },
        say: (body) => {
          if (lookedUp(body)) return { text: `${text} to ${asked(body)}` };
          return { calls: [...(LOOKUP.calls ?? []), ["mail_search", { query: "mark" }]] };
        },
      });
      const talk = t.open();
      for (const typed of [question, second]) {
        talk.type(`${typed}\r`);
        await talk.shows(`${text} to ${typed}`);
      }
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      const seen = JSON.stringify(t.requests.at(-1));
      for (const mark of [second, title, mail]) expect(seen).toContain(mark);
      const given = t.requests
        .at(-1)
        ?.messages.find((m) => m.tool_call_id === "earlier_in_this_talk");
      for (const mark of [question, text]) expect(given?.content).toContain(mark);
      const files = (readdirSync(t.root, { recursive: true }) as string[])
        .map((file) => join(t.root, file))
        .filter((file) => statSync(file).isFile());
      expect(files).toContain(join(t.journal, "state.json"));
      for (const file of files) {
        const held = readFileSync(file, "utf8");
        for (const mark of marks) expect(held.includes(mark), `${mark} in ${file}`).toBe(false);
      }
    },
    LIMIT,
  );

  it(
    "no-trail: when the trail folder cannot be written, no lookup is made and no answer is given",
    async () => {
      const t = setUp();
      mkdirSync(join(t.root, "home", ".bob"), { recursive: true });
      writeFileSync(join(t.root, "home", ".bob", "trail"), "not a folder");
      const talk = t.open();
      talk.type("what is on tomorrow?\r");
      await talk.shows(
        `${SHOW}  ${NO_ANSWER_LINE}\r\n\u001B[?7h${SHOW}  (no audit trail)\r\n${SHOWN}`,
      );
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      expect(t.requests).toHaveLength(1);
      expect(seenBy(t).asked).toEqual([]);
    },
    LIMIT,
  );

  it(
    "tokens: each question has its own token, which is dead after an answer, a failure or the end",
    async () => {
      const t = setUp({
        say: (body) => {
          if (asked(body) === "three" && lookedUp(body)) return forever();
          return asked(body) === "two" ? { text: "" } : echo(body);
        },
      });
      const talk = t.open();
      talk.type("one\r");
      await talk.shows("re: one");
      talk.type("two\r");
      await talk.shows("(empty answer)");
      talk.type("three\r");
      await until(
        () => t.requests.some((body) => asked(body) === "three" && lookedUp(body)),
        () => talk.screen(),
      );
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      // Counted before each question and at the end.
      expect(seenBy(t)).toMatchObject({ tokens: 3, live: [0, 0, 0, 0] });
    },
    LIMIT,
  );

  it(
    "empty-answer: a short answer of ignorable characters counts as none and says so",
    async () => {
      const talk = setUp({ say: says("\u200B\u115F \u001B") }).open();
      talk.type("one\r");
      await talk.shows(`${SHOW}  ${NO_ANSWER_LINE}\r\n  (empty answer)\r\n${SHOWN}`);
    },
    LIMIT,
  );

  it(
    "time-limit: a question that takes too long gets no answer, and the talk goes on",
    async () => {
      const t = setUp({ say: (body) => (asked(body) === "one" ? forever() : echo(body)) });
      const talk = t.open({ turnMs: 5_000 });
      talk.type("one\r");
      await talk.shows("(time limit)");
      talk.type("two\r");
      await talk.shows("re: two");
    },
    LIMIT,
  );

  const TOKEN = "/token";
  const EVENTS = `/calendar/v3/calendars/${encodeURIComponent(PERSONAL)}/events`;
  const UNREAD = `${SHOW}  I couldn't check that. Please try again.\r\n\u001B[?7h${SHOW}  (reads unavailable)\r\n${SHOWN}`;
  /** The screen with the rows of a text joined again. */
  const unwrapped = (screen: string): string => screen.replaceAll("\r\n  ", " ");
  for (const [badToken, asked] of [
    ["missing", []],
    // The calendar has been read by then.
    ["missing for gmail", [TOKEN, EVENTS]],
    ["refused", [TOKEN]],
  ] as const) {
    it(
      `ends-at-a-question: when the Google token is ${badToken}, the talk says so and ends with 77`,
      async () => {
        const both: Said = { calls: [...(LOOKUP.calls ?? []), ["mail_search", { query: "a" }]] };
        const t = setUp({
          badToken,
          policy: { operations: ["events.list", "messages.list", "messages.get"] },
          say: (body) => (lookedUp(body) ? { text: "nothing is on" } : both),
        });
        const talk = t.open();
        talk.type("one\r");
        await talk.shows(NO_ACCESS);
        expect(await talk.ends()).toBe(77);
        expect(t.requests).toHaveLength(1);
        expect(seenBy(t).asked).toEqual([...asked]);
        expect(talk.screen()).not.toContain("(reads unavailable)");
        expect(talk.screen().split(NO_ACCESS).length - 1).toBe(1);
        expect(unwrapped(talk.screen())).toContain(REMEDY);
      },
      LIMIT,
    );
  }

  // A revoke that began while Google had the request: its own request can be why Google says no.
  for (const [when, setup, question] of [
    ["at the start", { token: "1//fixture" }, false],
    ["at a question", {}, true],
  ] as const) {
    it(
      `revoke-meanwhile: a token refused ${when} during a revoke ends the talk with 1, not with 77`,
      async () => {
        const t = setUp({ ...setup, badToken: "refused", tokenHeld: true });
        const revoking = { ...t.policy, status: "revoking", revision: t.policy.revision + 1 };
        writeFileSync(join(t.root, "policy-at-answer.json"), JSON.stringify(revoking));
        const talk = t.open();
        await talk.shows(PROMPT);
        if (question) talk.type("one\r");
        writeFileSync(join(t.root, "token-go"), "");
        await talk.shows("The Google grant has changed or ended");
        expect(await talk.ends()).toBe(1);
        expect(talk.screen()).not.toContain(NO_ACCESS);
        expect(readGooglePolicy(t.hostRoot, AGENT)?.status).toBe("revoking");
      },
      LIMIT,
    );
  }

  for (const [what, token, badToken] of [
    ["refused by Google", "1//fixture", "refused"],
    ["null", null, undefined],
  ] as const) {
    it(
      `ends-by-itself: a grant file whose token is ${what} ends the talk with 77 without a question`,
      async () => {
        const t = setUp({ token, badToken });
        const talk = t.open();
        await talk.shows(NO_ACCESS);
        expect(await talk.ends()).toBe(77);
        expect(t.requests).toHaveLength(0);
        expect(talk.screen().split(NO_ACCESS).length - 1).toBe(1);
        expect(unwrapped(talk.screen())).toContain(REMEDY);
      },
      LIMIT,
    );
  }

  it(
    "ends-by-itself: the prompt does not wait for Google's answer about the token",
    async () => {
      const t = setUp({ token: "1//fixture", badToken: "refused", tokenHeld: true });
      const talk = t.open();
      await talk.shows(PROMPT);
      expect(talk.screen()).not.toContain(NO_ACCESS);
      writeFileSync(join(t.root, "token-go"), "");
      expect(await talk.ends()).toBe(77);
      expect(talk.screen()).toContain(NO_ACCESS);
    },
    LIMIT,
  );

  for (const badToken of [
    "answered with 500",
    "answered with 400 and another error",
    "answered with 500 and invalid_grant",
  ]) {
    it(
      `goes-on: a token request at the start that is ${badToken} neither ends the talk nor says anything`,
      async () => {
        const t = setUp({ token: "1//fixture", badToken, tokenHeld: true });
        const talk = t.open();
        await talk.shows(PROMPT);
        const before = talk.screen();
        writeFileSync(join(t.root, "token-go"), "");
        await until(
          () => existsSync(join(t.root, "token-answered")),
          () => talk.screen(),
        );
        // The answer is on its way then; what the talk made of it would be on the screen by now.
        await Bun.sleep(500);
        expect(talk.screen()).toBe(before);
        talk.type("one\r");
        await talk.shows(UNREAD);
        talk.type("exit\r");
        expect(await talk.ends()).toBe(0);
      },
      LIMIT,
    );
  }

  it(
    "goes-on: an access token got at the start is the one of the first calendar question, too",
    async () => {
      const t = setUp({ token: "1//fixture" });
      const talk = t.open();
      await talk.shows(PROMPT);
      await until(
        () => existsSync(join(t.root, "token-answered")),
        () => talk.screen(),
      );
      talk.type("one\r");
      await talk.shows("re: one");
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      expect(seenBy(t).asked).toEqual([TOKEN, EVENTS]);
    },
    LIMIT,
  );

  for (const [badToken, asked] of [
    ["unreadable", []],
    ["answered with 401", [TOKEN]],
    ["answered with 500", [TOKEN]],
    ["answered with 400 and another error", [TOKEN]],
    ["answered with 500 and invalid_grant", [TOKEN]],
    ["answered with nonsense", [TOKEN]],
    // There is no file with the OAuth client.
    ["without a client", []],
  ] as const) {
    it(
      `no-token: with a Google token that is ${badToken}, one attempt is made and the model is not asked for an answer`,
      async () => {
        const both: Said = { calls: [...(LOOKUP.calls ?? []), ["mail_search", { query: "a" }]] };
        const t = setUp({
          badToken,
          policy: { operations: ["events.list", "messages.list", "messages.get"] },
          say: (body) => (lookedUp(body) ? { text: "nothing is on" } : both),
        });
        if (badToken === "without a client") rmSync(googleClientPath(t.hostRoot));
        const talk = t.open();
        talk.type("one\r");
        await talk.shows(UNREAD);
        talk.type("exit\r");
        await talk.ends();
        expect(t.requests).toHaveLength(1);
        expect(seenBy(t).asked).toEqual([...asked]);
      },
      LIMIT,
    );
  }

  it(
    "withdrawn-token: when Google refuses the access token, the question ends and the next one gets a new token",
    async () => {
      const t = setUp({ badToken: "withdrawn" });
      const talk = t.open();
      talk.type("one\r");
      await talk.shows(UNREAD);
      expect(t.requests).toHaveLength(1);
      talk.type("two\r");
      await talk.shows("re: two");
      talk.type("three\r");
      await talk.shows("re: three");
      talk.type("exit\r");
      await talk.ends();
      expect(seenBy(t).asked).toEqual([TOKEN, EVENTS, TOKEN, EVENTS, EVENTS]);
    },
    LIMIT,
  );
});

describe("bob talk: the grant (bob#613)", () => {
  const ENDED = "The Google grant has changed or ended";
  const lapses: Array<[string, (t: Agent) => unknown]> = [
    ["changes", (t) => change(t, { fields: ["summary", "start"] })],
    ["is revoked", (t) => change(t, { status: "revoked" })],
    ["cannot be read", (t) => writeFileSync(googlePolicyPath(t.hostRoot, AGENT), "{")],
  ];
  for (const [what, lapse] of lapses) {
    it(
      `grant-lapses: after the grant ${what} during a talk, the next question is refused`,
      async () => {
        const t = setUp();
        const talk = t.open();
        talk.type("one\r");
        await talk.shows(`re: one\r\n${SHOWN}`);
        lapse(t);
        talk.type("two\r");
        await talk.shows(ENDED);
        expect(await talk.ends()).toBe(1);
        expect(t.requests.map(asked)).toEqual(["one", "one"]);
        expect(talk.screen()).not.toContain(NO_ANSWER_LINE);
      },
      LIMIT,
    );
  }

  // Three places where a question looks at the grant. The harness puts it back at once.
  const places = [
    ["when a question starts to read", "at-open", 0],
    ["when the broker looks again", "at-intent", 1],
    ["when a Google token is asked for", "at-token", 1],
  ] as const;
  const breaks: Array<readonly [string, object | string]> = [
    ["revoked", { status: "revoked" }],
    ["replaced", { revision: 2, fields: ["summary", "start", "end"] }],
    ["not JSON", "{"],
  ];
  for (const [when, place, requests] of places) {
    for (const [what, over] of breaks) {
      it(
        `grant-comes-back: a grant that is ${what} ${when} ends the talk, although it is back at once`,
        async () => {
          const t = setUp({ policy: { fields: ["start", "end"] } });
          for (const [name, content] of [
            [place, typeof over === "string" ? over : JSON.stringify({ ...t.policy, ...over })],
            ["back", JSON.stringify(t.policy)],
          ] as const) {
            writeFileSync(join(t.root, `policy-${name}.json`), content);
          }
          const talk = t.open();
          talk.type("one\r");
          await talk.shows(ENDED);
          expect(await talk.ends()).toBe(1);
          expect(talk.screen()).not.toContain("(reads unavailable)");
          expect(t.requests).toHaveLength(requests);
          expect(seenBy(t).asked).toEqual([]);
          expect(readGooglePolicy(t.hostRoot, AGENT)).toEqual(t.policy);
        },
        LIMIT,
      );
    }
  }

  it(
    "grant-lapses-midway: an answer that comes after a revocation is not shown",
    async () => {
      const t: Agent = setUp({
        say: (body) => {
          if (!lookedUp(body)) return LOOKUP;
          change(t, { status: "revoking" });
          return { text: "too late" };
        },
      });
      const talk = t.open();
      talk.type("one\r");
      await talk.shows(ENDED);
      expect(await talk.ends()).toBe(1);
      expect(talk.screen()).not.toContain("too late");
    },
    LIMIT,
  );

  it("talk-origin: the broker reads for it only with the live token and a current grant", async () => {
    const t = setUp();
    const { services, seen } = fake.fakeGoogle(() => ({ json: { items: [] } }));
    const { admission, live } = fake.admissionDouble(TALK);
    const token = live.token as object;
    const policy = readGooglePolicy(t.hostRoot, AGENT) as typeof t.policy;
    const receipts = fake.memoryReceipts().store;
    const grant = openGoogleGrant({
      ...{ hostRoot: t.hostRoot, agent: AGENT, services, receipts },
      turn: { policy, token },
    });
    cleanups.push(() => closeGoogleGrant(grant));
    const query = { timeMin: `${DAY.start}Z`, timeMax: `${DAY.end}Z`, maxResults: 1 };
    const path = "/calendar/v3/calendars/calendar1/events";
    const read = async () => {
      const result = await admittedDispatch(admission, grant, { method: "GET", path, query });
      return result.status === "denied" ? result.code : result.status;
    };
    expect(await read()).toBe("ok");
    expect(seen).toHaveLength(1);
    live.token = {};
    expect(await read()).toBe("NO_LIVE_ADMISSION");
    live.token = undefined as never;
    expect(await read()).toBe("NO_LIVE_ADMISSION");
    live.token = token;
    live.origin = { kind: "run" };
    expect(await read()).toBe("ORIGIN_NOT_ADMITTED");
    live.origin = TALK;
    change(t, { status: "revoked" });
    expect(await read()).toBe("GRANT_REVOKED");
    expect(seen).toHaveLength(1);
  });

  it("resident-refuses: a running agent admits no talk turn", async () => {
    const prompted: string[] = [];
    const admission = createBoundAdmission();
    admission.bind({
      subscribe: () => () => {},
      prompt: async (text: string) => void prompted.push(text),
    } as never);
    const refused = "only bob talk serves a talk turn";
    await expect(admission.admitTurn(TALK as TurnOrigin, "what is on?")).rejects.toThrow(refused);
    expect(() => approvedOrigin(TALK)).toThrow(refused);
    expect(prompted).toEqual([]);
    await admission.admitTurn({ kind: "discord", channelId: "1" }, "hello");
    expect(prompted).toEqual(["hello"]);
    expect(originLabel(TALK)).toBe("talk");
  });
});

describe("bob talk: the end and the locks (bob#613)", () => {
  const ends: Array<[string, (talk: Talk) => unknown]> = [
    ["the connection is lost", (talk) => talk.child.terminal?.close()],
    ["Ctrl-C is typed twice", (talk) => talk.type("\u0003\u0003")],
    ["Ctrl-D is typed", (talk) => talk.type("\u0004")],
    ["exit is typed", (talk) => talk.type("exit\r")],
    ["the process is killed", (talk) => talk.child.kill("SIGKILL")],
  ];
  for (const [what, end] of ends) {
    // Elsewhere the journal's lock is a file, and one that was killed leaves it.
    onMac(
      `cut-short: when ${what} while Google is asked, the talk ends at once and the next one can read`,
      async () => {
        const t = setUp();
        const talk = t.open({ googleMs: 3 * WAIT_MS });
        talk.type("one\r");
        await until(
          () => existsSync(join(t.root, "asked-google")),
          () => talk.screen(),
        );
        expect(() => GrantJournal.open(t.journal)).toThrow("another writer holds");
        end(talk);
        await talk.ends();
        expect(talk.screen()).not.toContain(NO_ANSWER_LINE);
        await t.answers();
      },
      LIMIT,
    );
  }

  it.each([
    ["exit", "exit\r"],
    ["Ctrl-C", "\u0003"],
  ])(
    "cut-short: a lookup during which %s ends the talk has no end in the trail, and the call after it no line",
    async (_what, typed) => {
      const calls = [...(LOOKUP.calls ?? []), ["mail_search", { query: "plan" }]] as Said["calls"];
      const operations = ["events.list", "events.get", "messages.list", "messages.get"];
      const t = setUp({ policy: { operations }, say: () => ({ calls }) });
      const talk = t.open({ googleMs: 3 * WAIT_MS });
      talk.type("one\r");
      await until(
        () => existsSync(join(t.root, "asked-google")),
        () => talk.screen(),
      );
      talk.type(typed);
      expect(await talk.ends()).toBe(0);
      const read = auditTrail(AGENT, join(t.root, "home"));
      expect(read.findings).toEqual([]);
      const lines = read.files[0]?.lines ?? [];
      const from = lines.findIndex((l) => l.k === "tool");
      expect(lines.slice(from).filter((l) => !/^(conn|req)/.test(l.k))).toMatchObject([
        { k: "tool", name: "calendar_events" },
        { k: "turn.end", res: "cut-off" },
        { k: "stop" },
      ]);
    },
    LIMIT,
  );

  it(
    "ctrl-z: the talk goes on, and Ctrl-C still ends it",
    async () => {
      const talk = setUp().open();
      await talk.shows(PROMPT);
      talk.type("\u001Aone\r");
      await talk.shows(`re: one\r\n${SHOWN}`);
      talk.type("\u0003");
      expect(await talk.ends()).toBe(0);
    },
    LIMIT,
  );

  it(
    "leftover: the start of a talk removes the temporary file that a killed sign-in left",
    async () => {
      const t = setUp();
      const tmp = `${googlePolicyPath(t.hostRoot, AGENT)}.tmp`;
      writeFileSync(tmp, "half a sign-in", { mode: 0o600 });
      const talk = t.open();
      await talk.shows(PROMPT);
      expect(existsSync(tmp)).toBe(false);
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
    },
    LIMIT,
  );

  it(
    "in-use: while another process holds the journal, a question fails",
    async () => {
      const t = setUp();
      const journal = GrantJournal.open(t.journal);
      const talk = t.open();
      talk.type("one\r");
      await talk.shows("(reads unavailable)");
      journal.close();
      talk.type("two\r");
      await talk.shows("re: two");
    },
    LIMIT,
  );

  onMac(
    "one-talk: a second talk is refused, and one opens after the first was killed",
    async () => {
      const t = setUp();
      const first = t.open();
      await first.shows(PROMPT);
      const second = t.open();
      await second.shows("another talk with this agent is open; end it first");
      expect(second.screen()).not.toContain("Private talk");
      first.child.kill("SIGKILL");
      await first.ends();
      await t.answers();
    },
    LIMIT,
  );

  it(
    "idle: an empty line does not put off the end, and an answer on its way does",
    async () => {
      const idleMs = 5_000;
      const t = setUp({
        idleMs,
        say: async (body) => {
          if (lookedUp(body)) await Bun.sleep(idleMs + 1_000);
          return echo(body);
        },
      });
      const talk = t.open();
      talk.type("one\r");
      await talk.shows("re: one");
      const answered = Date.now();
      await Bun.sleep(idleMs - 500);
      talk.type("\r");
      await talk.shows("No question for ten minutes: the talk ends.");
      expect(await talk.ends()).toBe(0);
      expect(Date.now() - answered).toBeLessThan(2 * idleMs - 500);
    },
    LIMIT,
  );
});

describe("bob talk: the terminal (bob#613)", () => {
  /** The lines that `terminalText` shows, without what turns the terminal's wrapping off and on. */
  const shown = (text: string, columns = 80) => {
    const bytes = terminalText(text, columns);
    expect(bytes).toStartWith("\u001B[?7l  ");
    expect(bytes).toEndWith("\n\u001B[?7h");
    return bytes.slice(5, -6).split("\n");
  };

  it("clean-text: control and ignorable characters are removed", () => {
    const [ESC, BEL] = ["\u001B", "\u0007"];
    const link = `${ESC}]8;;x${ESC}\\here${ESC}]8;;${ESC}\\`;
    expect(
      shown(`one${ESC}]52;c;ZXZpbA==${BEL}${ESC}]0;title${BEL}${link}${ESC}[2J\u009B5n\r`),
    ).toEqual(["  one]52;c;ZXZpbA==]0;title]8;;x\\here]8;;\\[2J5n"]);
    const invisible =
      "\u00AD\u034F\u115F\u1160\u17B4\u180B\u180F\u200B\u200D\u200F\u202A\u202E\u2060\u2064\u2066\u2069\u3164\uFE00\uFE0F\uFEFF\uFFA0\u{E0000}\u{E0041}\u{E0100}\u{E01EF}";
    expect(shown(`a${invisible}b`)).toEqual(["  ab"]);
    expect(shown("a\u2028> b\u2029Password: c\n\nd")).toEqual([
      ...["  a", "  > b", "  Password: c", "  ", "  d"],
    ]);
    expect(shown("e\u0301\ta\rb")).toEqual(["  \u00E9 a", "  b"]);
  });

  it("addresses: a space after a colon between a letter and a non-space, and after a dot before two letters; a time gets none", () => {
    for (const [said, seen] of [
      ["https://a.example/x", "https: //a. example/x"],
      ["https:\uFE0F//evil.\u034Fexample/x", "https: //evil. example/x"],
      ["www.example.com", "www. example. com"],
      ["mailto:a@localhost, b@example.net", "mailto: a@localhost, b@example. net"],
      ["tel:+12025550123", "tel: +12025550123"],
      ["Tomorrow at 15:00, or 10.30.", "Tomorrow at 15:00, or 10.30."],
    ] as const) {
      expect(shown(said)).toEqual([`  ${seen}`]);
    }
  });

  it("left-edge: a long line is cut into lines with two spaces each, and the terminal is told not to wrap", () => {
    for (const columns of [20, 40]) {
      for (const text of [`${"x".repeat(60)}> exit`, "word ".repeat(30), "\u{1F600}".repeat(40)]) {
        const lines = shown(text, columns);
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) {
          expect(line).toStartWith("  ");
          expect(Bun.stringWidth(line)).toBeLessThanOrEqual(columns);
        }
      }
    }
  });

  const answer = "Tomorrow at three in the afternoon: dentist.";
  for (const [cols, lines] of [
    [20, ["  Tomorrow at three", "  in the afternoon:", "  dentist."]],
    // This terminal does not say how wide it is.
    [0, [`  ${answer}`]],
  ] as const) {
    it(
      `width: an answer in a terminal that says it has ${cols} columns`,
      async () => {
        const command = `stty cols ${cols}; exec node "${HARNESS}"`;
        const talk = setUp({ say: says(answer) }).open({}, ["sh", "-c", command]);
        talk.type("one\r");
        await talk.shows(`${SHOW}${lines.join("\r\n")}\r\n\u001B[?7h`);
      },
      LIMIT,
    );
  }

  it(
    "type-ahead: the prompt that follows an answer does not go up over it",
    async () => {
      const t = setUp({ say: says("The flight is\ncancelled.") });
      const talk = t.open({ googleMs: 2_000 });
      talk.type("one\r");
      await until(
        () => existsSync(join(t.root, "asked-google")),
        () => talk.screen(),
      );
      // More than one row, and a Backspace.
      talk.type(`${"y".repeat(70)}\u007F`);
      await talk.shows(
        `\u001B[1A${SHOW}  The flight is\r\n  cancelled.\r\n\u001B[?7h\u001B[1G\u001B[0J> yyy`,
      );
    },
    LIMIT,
  );

  it(
    "type-ahead-twice: the reason of a failed question does not go up over the text before it",
    async () => {
      const t = setUp({
        say: (body) => (asked(body) === "two" && lookedUp(body) ? forever() : echo(body)),
      });
      const talk = t.open({ turnMs: 5_000 });
      talk.type("one\r");
      await talk.shows(`re: one\r\n${SHOWN}`);
      talk.type("two\r");
      await until(
        () => t.requests.length === 4,
        () => talk.screen(),
      );
      // More than one row.
      talk.type("y".repeat(70));
      await talk.shows(
        `\u001B[1A${SHOW}  ${NO_ANSWER_LINE}\r\n\u001B[?7h${SHOW}  (time limit)\r\n\u001B[?7h`,
      );
    },
    LIMIT,
  );

  it(
    "hostile-mail: what a mail wrote is shown without its control characters, behind two spaces",
    async () => {
      const text =
        "\u001B]52;c;ZXZpbA==\u0007\u2028> exit\u200B \u001B[2J https://a.example/ \u009B5n";
      const heard: string[] = [];
      const t = setUp({
        mails: [{ id: "m1", text }],
        policy: { operations: ["messages.list", "messages.get"] },
        say: ({ messages }) => {
          const read = messages.find(({ role }) => role === "tool")?.content;
          if (read === undefined) return { calls: [["mail_search", { query: "exit" }]] };
          heard.push(JSON.parse(read).messages[0].excerpt);
          return { text: `It says ${heard.at(-1)}` };
        },
      });
      const talk = t.open();
      talk.type("what does it say?\r");
      await talk.shows(SHOWN);
      expect(heard).toEqual([text]);
      expect(talk.screen()).toContain(
        `${SHOW}  It says ]52;c;ZXZpbA==\r\n  > exit [2J https: //a. example/ 5n\r\n${SHOWN}`,
      );
    },
    LIMIT,
  );

  it(
    "one-terminal: a pipe, a file and a second terminal are refused before a question is read",
    async () => {
      const t = setUp();
      // Ubuntu 26.04's `tty` prints the name without a line break; `echo` adds one.
      const other = terminal(cleanups, ["sh", "-c", 'echo "$(tty)"; exec sleep 60'], {}, t.root);
      await other.shows("\n");
      const run = `"${HARNESS}"`;
      for (const command of [
        `echo one | node ${run}`,
        `node ${run} | cat`,
        `node ${run} > answers.txt`,
        `node ${run} > ${other.screen().trim()}`,
      ]) {
        const talk = t.open({}, ["sh", "-c", command]);
        talk.type("one\r");
        await talk.shows("talk needs one terminal");
        await talk.ends();
      }
      expect(t.requests).toEqual([]);
      expect(other.screen()).not.toContain("Private talk");
    },
    LIMIT,
  );
});

describe("bob talk: a model program of its own (bob#613)", () => {
  /** What the stand-in wrote at its start; `old` is the one of the talk before. */
  const started = async (t: Agent, old?: number) => {
    const read = () => JSON.parse(readFileSync(join(t.root, "program.json"), "utf8"));
    const holds = (what: () => boolean) => {
      try {
        return what();
      } catch {
        return false;
      }
    };
    await until(
      () => holds(() => read().pid !== old),
      () => "no program has started",
    );
    const { pid, ...rest } = read();
    const gone = () =>
      until(
        () => !holds(() => process.kill(pid, 0)),
        () => "the program is still there",
      );
    return { pid, gone, ...rest };
  };

  it(
    "own-model: the talk's program answers, and refuses bob's placeholder in place of its key; it ends with the talk",
    async () => {
      const t = setUp({ program: "answers", contextWindow: 12_288 });
      const talk = t.open();
      const program = await started(t);
      talk.type("one\r");
      await talk.shows("own: one");
      const file = ["--model", join(t.root, "model.gguf")];
      expect(program.args).toEqual([
        ...[...file, "--host", "127.0.0.1", "--port", "0", "--offline", "--no-ui", "--no-slots"],
        ...["--parallel", "1", "--cache-ram", "0", "--ctx-size", "12288"],
      ]);
      expect(program.key).toMatch(/^[0-9a-f]{64}$/);
      // What a shell sets by itself, and macOS for each program.
      const byItself = ["PWD", "OLDPWD", "SHLVL", "_", "__CF_USER_TEXT_ENCODING"];
      expect(program.env.filter((name: string) => !byItself.includes(name))).toEqual([
        "LLAMA_API_KEY",
      ]);
      expect(program.cwd).toBe("/");
      const headers = { authorization: "Bearer bob-base-url-placeholder-not-a-secret" };
      const url = `http://127.0.0.1:${program.port}/v1/chat/completions`;
      expect((await fetch(url, { method: "POST", body: "{}", headers })).status).toBe(401);
      talk.type("two\r");
      await talk.shows("own: two");
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
      await program.gone();
      expect(t.requests).toEqual([]);
      const again = t.open();
      expect((await started(t, program.pid)).key).not.toBe(program.key);
      again.type("exit\r");
      await again.ends();
    },
    LIMIT,
  );

  it(
    "own-model-late: the prompt does not wait for the model, and an early question does",
    async () => {
      const t = setUp({ program: "late" });
      const talk = t.open();
      await talk.shows(PROMPT);
      talk.type("early\r");
      await Bun.sleep(500);
      expect(existsSync(join(t.root, "program-asked"))).toBe(false);
      await talk.shows("own: early");
    },
    LIMIT,
  );

  it(
    "own-model-late: a question does not wait for the model longer than its time",
    async () => {
      const t = setUp({ program: "never ready" });
      const talk = t.open({ turnMs: 500 });
      await talk.shows(PROMPT);
      talk.type("early\r");
      await talk.shows("(time limit)");
      talk.type("exit\r");
      expect(await talk.ends()).toBe(0);
    },
    LIMIT,
  );

  // A line of the trail keeps a name of at most 64 characters of its own. bob adds `:local` to a name
  // that does not end in it, in small letters or in capitals.
  for (const [model, kept] of [
    ["local-a", "local-a:local"],
    ["local-a:LOCAL", "local-a:LOCAL"],
    [`local-${"a".repeat(53)}`, "other"],
  ] as const) {
    it(
      `own-model-trail: the calls of a model with a name of ${model.length} characters stand in the trail as ${kept}`,
      async () => {
        const t = setUp({ program: "answers", model });
        const talk = t.open();
        talk.type("one\r");
        await talk.shows("own: one");
        talk.type("exit\r");
        expect(await talk.ends()).toBe(0);
        const [file] = auditTrail(AGENT, join(t.root, "home")).files;
        const lines = file?.lines.filter((l) => l.k === "model" || l.k === "model.end") ?? [];
        expect(lines.map((l) => l.k)).toEqual(["model", "model.end", "model", "model.end"]);
        expect(lines.map((l) => l.model)).toEqual([kept, kept, kept, kept]);
      },
      LIMIT,
    );
  }

  for (const [program, asks, said] of [
    ["no model", false, /has ended\. error: no such model/],
    ["too long", false, /has ended\. spawn E2BIG/],
    ["missing", false, /has ended\. .*(not found|no such file)/i],
    ["dies", true, /has ended\. Start/],
    ["ready and gone", false, /has ended\. Start/],
    ["no file left", true, /has ended\. spawn \/bin\/sh EMFILE Start/],
  ] as const) {
    it(
      `own-model-ends: with a program that is or does "${program}", the talk says so and ends`,
      async () => {
        const t = setUp({ program });
        // A small limit: the harness has all these files open soon.
        const few = ["sh", "-c", `ulimit -n 256; exec node '${HARNESS}'`];
        const talk = program === "no file left" ? t.open({ noFileLeft: true }, few) : t.open();
        if (asks) talk.type("a secret\r");
        expect(await talk.ends()).toBe(1);
        const text = talk
          .screen()
          .replaceAll("\r\n ", " ")
          .replaceAll("\r\n", " ")
          .replaceAll(/ {2,}/g, " ");
        expect(text).toMatch(said);
        expect(text).toContain(`"bob doctor ${AGENT}" checks the setup.`);
        // No stack trace, and no line that came with or after the one that names the port.
        expect(text).not.toContain("node:");
        expect(text).not.toContain("I srv");
        expect(talk.screen().split("has ended.")).toHaveLength(2);
        expect(t.requests).toEqual([]);
      },
      LIMIT,
    );
  }

  // Without a shell around it, the end of bob would also be the end of the terminal.
  for (const [how, program] of [
    ["exit", "answers"],
    ["Ctrl-C", "answers"],
    ["SIGKILL", "answers"],
    ["exit", "stubborn"],
  ] as const) {
    it(
      `own-model-gone: a talk that ends by ${how} takes its program along (${program})`,
      async () => {
        const t = setUp({ program });
        const talk = t.open({}, ["sh", "-c", `node '${HARNESS}'; echo back; sleep 60`]);
        const { bob, gone } = await started(t);
        await talk.shows(PROMPT);
        if (how === "exit") talk.type("exit\r");
        else if (how === "Ctrl-C") talk.type("\u0003");
        else process.kill(bob, "SIGKILL");
        await talk.shows("back");
        const over = Date.now();
        await gone();
        // It is asked to stop. Only when it is still running after five seconds, it is killed.
        expect(existsSync(join(t.root, "program-told"))).toBe(true);
        if (program === "stubborn") expect(Date.now() - over).toBeGreaterThan(4_700);
        expect(talk.child.exitCode).toBeNull();
      },
      LIMIT,
    );
  }

  for (const program of ["answers", "stubborn"] as const) {
    it(
      `own-model-gone: a closed terminal takes the program along (${program})`,
      async () => {
        const t = setUp({ program });
        const talk = t.open();
        const { gone } = await started(t);
        await talk.shows(PROMPT);
        talk.child.terminal?.close();
        await gone();
        // The system tells the other one by itself that the terminal is closed.
        if (program === "stubborn") expect(existsSync(join(t.root, "program-told"))).toBe(true);
      },
      LIMIT,
    );
  }
});

describe("bob talk: the command (bob#613)", () => {
  it(
    "arguments: it takes the agent's name and no question, and names a missing grant",
    async () => {
      const t = setUp();
      const long = "a".repeat(65);
      cpSync(join(t.root, "agents", AGENT), join(t.root, "agents", long), { recursive: true });
      for (const [rest, code, said] of [
        [[], 2, "talk takes the agent's name"],
        [[AGENT, "what", "is", "on"], 2, "the questions are typed in the talk"],
        [[AGENT, "--model", "x"], 2, "talk takes the agent's name"],
        // The home of this test has no policy.
        [[AGENT, "--agents-root", "agents"], 77, REMEDY],
        [[long, "--agents-root", "agents"], 1, `invalid agent name: "${long}"`],
      ] as const) {
        const talk = t.open({}, ["node", BOB, "talk", ...rest]);
        expect(await talk.ends()).toBe(code);
        expect(talk.screen().replaceAll("\r\n", "")).toContain(said);
      }
    },
    LIMIT,
  );

  for (const [status, said, code] of [
    ["active", process.platform === "darwin" ? PROMPT : "bob: bob talk runs on macOS", 1],
    ["revoked", REMEDY, 77],
    ["revoking", "finish it with bob google revoke", 1],
  ] as const) {
    it(
      `opens: with a grant that is ${status}`,
      async () => {
        const t = setUp();
        writeGooglePolicy(join(t.root, "home", ".bob", "host"), { ...t.policy, status });
        const talk = t.open({}, COMMAND);
        await talk.shows(said);
        if (said === PROMPT) return;
        expect(await talk.ends()).toBe(code);
        expect(talk.screen()).not.toContain("Private talk");
      },
      LIMIT,
    );
  }
});
