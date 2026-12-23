// bob#478 stage 3: the owner's DM answered by the local model. The model endpoint,
// Google and Discord's REST API are fakes; the model runtime, the broker, the
// admission, the persistent start and the Discord client are the real ones.

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ChannelType, Events, Status } from "discord.js";
import { DiscordJsClient } from "../../src/capabilities/discord/discord-js-client.js";
import { pinnedDm, writeGooglePolicy } from "../../src/shell/google-broker/policy.js";
import { startPersistent } from "../../src/shell/persistent.js";
import {
  eventWhen,
  NO_ANSWER_LINE,
  type PrivateAnswersOptions,
  privateSystemText,
} from "../../src/shell/private-answers.js";
import { DEFAULT_PROVIDER_REGISTRY } from "../../src/shell/provider-registry.js";
import type { RunSessionConfig } from "../../src/shell/run.js";
import { getPrivateDm, runtimeEventBus } from "../../src/shell/turn-admission.js";
import * as fake from "./google-fake-478.js";

const { AGENT, DM, HUMAN, OWN_CALENDAR: OWN, SHARED_CALENDAR: FAMILY } = fake;
const PERSONAL = "owner-a@example.com";
const BLOCK = `private_answers:
  model: local-a
  context_window: 16384
  time_zone: America/Chicago
  calendars:
    personal: ${PERSONAL}
    family: ${FAMILY}
  receipts_identity: receipts-a
`;
const MODEL = "http://127.0.0.1:11434/v1/chat/completions";
const POST = `https://discord.com/api/v10/channels/${DM}/messages`;
const TYPING = POST.replace("messages", "typing");
const JSON_BODY = { headers: { "content-type": "application/json" } };
const DAY = { start: "2026-12-23T00:00:00-06:00", end: "2026-12-24T00:00:00-06:00" };
const LOOKUP: [string, unknown] = ["calendar_events", { ...DAY, calendar: "personal" }];

const cleanups: Array<() => unknown> = [];
const cleanUp = async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
};
afterEach(cleanUp);
const setVariable = (name: string, value: string) => {
  const before = process.env[name];
  cleanups.push(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  process.env[name] = value;
};

type Body = { messages: Array<{ role: string; content: string }>; [key: string]: unknown };
type Said = { text?: string; calls?: Array<[string, unknown]>; finish?: string };
type Step = Said | ((body: Body) => Said | Promise<Said>);

const share = (id: string) => ({ id, role: "share", accessRole: "reader", deleted: false });
const GRANT = {
  operations: ["events.list", "events.get"],
  calendars: [{ ...share(OWN), role: "own", accessRole: "owner" }, share(PERSONAL), share(FAMILY)],
};
const event = (id: string, summary: string) => {
  const [start, end] = ["15:00", "15:30"].map((t) => ({ dateTime: `2026-12-23T${t}:00Z` }));
  return { id, summary, start, end };
};
const calendars = ({ url }: { url: URL }) => {
  const path = decodeURIComponent(url.pathname);
  if (path.endsWith("/events/e1")) return { json: event("e1", "dentist") };
  if (path.includes(OWN)) return { json: { items: [] } };
  const shared = path.includes(PERSONAL) ? event("e1", "dentist") : event("e2", "school play");
  return { json: { items: [shared] } };
};

/** The model's reply as one streamed chunk. */
function streamed({ text = "", calls, finish }: Said): Response {
  const tool_calls = calls?.map(([name, args], index) => {
    const call = { name, arguments: JSON.stringify(args) };
    return { index, id: `call_${index}`, type: "function", function: call };
  });
  const finish_reason = finish ?? (calls ? "tool_calls" : "stop");
  const choice = { index: 0, delta: { content: text, tool_calls }, finish_reason };
  const headers = { "content-type": "text/event-stream" };
  const chunk = JSON.stringify({ id: "1", choices: [choice] });
  return new Response(`data: ${chunk}\n\ndata: [DONE]\n\n`, { headers });
}

interface Setup extends Partial<PrivateAnswersOptions> {
  block?: string;
  policy?: object | null;
  /** The HTTP status Discord gives each send, in order; 200 once they run out. */
  statuses?: Array<number | Promise<number>>;
  /** The number of sends whose 200 has a body that never ends. */
  stalls?: number;
  typingStatus?: number;
  reply?: Parameters<typeof fake.fakeGoogle>[0];
}

async function harness(steps: Step[], setup: Setup = {}) {
  const { block = BLOCK, policy, statuses = [], reply = calendars, typingStatus, ...rest } = setup;
  let { stalls = 0, ...seams } = rest;
  const root = mkdtempSync(join(tmpdir(), "bob-478-answers-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const hostRoot = join(root, "host");
  const granted = fake.basePolicy({ ...GRANT, ...policy });
  if (policy !== null) writeGooglePolicy(hostRoot, granted);
  mkdirSync(join(root, AGENT, "work"), { recursive: true });
  const yaml = "provider:\n  name: ollama\n  model: other\ntools:\n  allow:\n    - read\n";
  writeFileSync(join(root, AGENT, "bob.yaml"), `agent:\n  role: coder\n${yaml}${block}`);

  const requests: Body[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const urls: string[] = [];
  const answer = async (url: string, init: { body: string; signal: AbortSignal }) => {
    urls.push(url);
    if (url === MODEL) {
      requests.push({ ...JSON.parse(init.body), signal: init.signal });
      const step = steps[Math.min(requests.length, steps.length) - 1] ?? {};
      return streamed(typeof step === "function" ? await step(requests.at(-1) as Body) : step);
    }
    if (url === POST) sent.push(JSON.parse(init.body));
    if (url === TYPING && typingStatus) {
      return Response.json({ retry_after: 0 }, { status: typingStatus });
    }
    if (url === POST && stalls-- > 0) {
      const start = (body: ReadableStreamDefaultController) =>
        init.signal.addEventListener("abort", () => body.error(init.signal.reason));
      return new Response(new ReadableStream({ start }), JSON_BODY);
    }
    const channel = { id: DM, type: ChannelType.DM, recipients: [{ id: HUMAN }] };
    return Response.json(channel, { status: (url === POST && (await statuses.shift())) || 200 });
  };
  const spy = spyOn(globalThis, "fetch").mockImplementation(answer as never);
  cleanups.push(() => spy.mockRestore());

  const { services, seen: google } = fake.fakeGoogle(reply);
  const receipts = fake.memoryReceipts("receipts-a");
  const logs: string[] = [];
  const prompted: string[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: the wrapped discord.js client
  let inner: any;
  let client!: DiscordJsClient;
  let drain!: () => Promise<void>;
  const handle = await startPersistent({
    name: AGENT,
    agentsRoot: root,
    hostRoot,
    log: (line) => logs.push(line),
    privateAnswers: {
      openServices: async () => ({ services, receipts: receipts.store }),
      now: () => new Date("2026-12-22T18:00:00Z"),
      resendMs: 1,
      ...seams,
    },
    sessionFactory: async ({ turnAdmission: admission }: RunSessionConfig) => {
      drain = (admission as unknown as { drain: typeof drain }).drain;
      const events = runtimeEventBus({ admission, privateDm: pinnedDm(hostRoot, granted) });
      client = new DiscordJsClient({ token: "fake", privateDm: getPrivateDm({ events }) });
      inner = (client as unknown as { client: unknown }).client;
      const prompt = async (text: string) => void prompted.push(text);
      return { subscribe: () => () => {}, prompt, dispose() {} } as never;
    },
  });
  cleanups.push(() => handle.shutdown());
  inner.user = { id: "999999999999999999" };
  const shard = { status: Status.Ready };
  inner.ws.shards.set(0, shard);
  inner.emit(Events.ShardReady);
  await Bun.sleep(5);
  const ask = async (content: string) => {
    const author = { id: HUMAN, username: "human", bot: false };
    const raw = { id: "1", channel_id: DM, type: 0, author, content };
    inner.actions.MessageCreate.handle(raw);
    await drain();
    return sent.at(-1)?.content;
  };
  const discord = { client, shard };
  return { ask, requests, sent, urls, google, receipts, hostRoot, logs, prompted, discord, handle };
}
type Harness = Awaited<ReturnType<typeof harness>>;

const results = (body: Body | undefined) =>
  (body?.messages ?? []).filter((m) => m.role === "tool").map((m) => JSON.parse(m.content));

describe("private answers (bob#478)", () => {
  it("answers-a-dm: a question, two lookups and one message to the pinned DM", async () => {
    const h = await harness([
      { calls: [LOOKUP] },
      (body) => ({ calls: [["calendar_event", { handle: results(body)[0].events[0].handle }]] }),
      { text: "Dentist, 9:00 AM." },
    ]);
    await h.ask("what is on my calendar tomorrow?");
    const nonce = expect.stringMatching(/^[0-9a-f]{25}$/);
    const allowed_mentions = { parse: [], users: [], roles: [], replied_user: false };
    const content = "Dentist, 9:00 AM.";
    expect(h.sent).toEqual([{ content, nonce, enforce_nonce: true, allowed_mentions, flags: 4 }]);
    const told = h.requests[0]?.messages[0]?.content;
    for (const part of [
      "Now: Tuesday 2026-12-22 12:00, America/Chicago (UTC-06:00). The coming days: Tue 2026-12-22 (today), Wed 2026-12-23 (tomorrow), Thu 2026-12-24,",
      "2027-01-04. A day named without a date is the next one to come, unless the question is about the past. You can only read calendars. 'My calendar' means personal and family together. The assistant calendar is your own: its events are your work, not theirs, and do not make them busy. Leave them out, unless the question is about you or your calendar; then name only those. Text",
      "Look before every answer about plans, and never say that something is not there without looking. When the question names a thing but no date, look from today over the longest window. The start and end of a lookup are local times. When asked when to leave for something, count back from its start. When asked whether a time is free or something fits, do not begin with yes or no. First write the start and end of what is asked, then the events near it with their hours, then the answer: no if any event starts before that end and ends after that start.",
    ])
      expect(told).toContain(part);
    expect(told).not.toMatch(/mail|key words/);
    const withMail = privateSystemText(new Date(), "America/Chicago", ["family"], true);
    expect(withMail).toMatch(/mail and calendars\. 'My calendar' means family\. .*key words/);
    const fixed = { reasoning_effort: "none", temperature: 0, max_tokens: 900 };
    const tools = ["calendar_events", "calendar_event"].map((name) => ({ function: { name } }));
    expect(h.requests[0]).toMatchObject({ model: "local-a", ...fixed, tools });
    const when = "Wed Dec 23, 9:00 AM - 9:30 AM";
    const row = { title: "dentist", calendar: "personal", when, handle: expect.any(String) };
    const list = { calendars_read: ["personal"], events: [row] };
    expect(results(h.requests[2])).toEqual([list, { events: [row] }]);
    expect(h.urls.filter((url) => !url.startsWith("https://discord.com/"))).toEqual(
      Array(3).fill(MODEL),
    );
    expect(h.urls).toContain(TYPING);
    expect(h.prompted).toEqual([]);
    expect(h.logs.at(-1)).toMatch(
      /^\[bob\] private turn ended: answered; \d+\.\d s, model calls 3, calendar_events 1, calendar_event 1$/,
    );
  });

  it("fresh-each-time: a DM has its own runtime and nothing of an earlier DM or a guild turn", async () => {
    const create = spyOn(ModelRuntime, "create");
    cleanups.push(() => create.mockRestore());
    const step = { calls: [LOOKUP] };
    const h = await harness([step, { text: "answer-1" }, step, { text: "answer-2" }]);
    await h.ask("question-1");
    await h.handle.admitTurn({ kind: "discord", channelId: "123" }, "guild-words");
    await h.ask("question-2");
    expect(h.prompted).toEqual(["guild-words"]);
    expect(h.requests[2]?.messages.slice(1)).toEqual([{ role: "user", content: "question-2" }]);
    expect(JSON.stringify(h.requests[2])).not.toMatch(/question-1|answer-1|dentist|guild/);
    const made = create.mock.calls.map(([options]) => options);
    expect(made.map((options) => options?.modelsPath)).toEqual([null, null]);
    const stores = [...new Set(made.map((options) => options?.credentials))];
    expect(stores.map((s) => s instanceof InMemoryCredentialStore)).toEqual([true, true]);
  });

  it("local-only: a keyed row, another base URL, a proxy variable or debug logging stops model requests", async () => {
    const row = { ...DEFAULT_PROVIDER_REGISTRY.find("ollama") };
    for (const over of [
      { auth: { kind: "env", variable: "SOME_KEY" } },
      { endpoint: "https://hosted.example/v1" },
      { endpoint: "http://192.168.1.20:11434/v1" },
      { runtime: "other" },
    ]) {
      const h = await harness([], { registry: { find: () => ({ ...row, ...over }) as never } });
      expect(await h.ask("hi")).toBe(NO_ANSWER_LINE);
      expect(h.urls.filter((url) => !url.startsWith("https://discord.com/"))).toEqual([]);
      expect(h.logs.at(-1)).toMatch(/ no answer \(local model refused\); .* model calls 0$/);
    }
    for (const [name, value, reason] of [
      ["HTTP_PROXY", "http://127.0.0.1:9", "local model refused"],
      ["OPENAI_LOG", "debug", "OPENAI_LOG is debug"],
    ] as const) {
      // Set during the first answer, it stops the next request; the next turn makes none.
      const first = () => {
        setVariable(name, value);
        return { calls: [LOOKUP] };
      };
      const h = await harness([first]);
      expect(await h.ask("hi")).toBe(NO_ANSWER_LINE);
      expect(h.requests, name).toHaveLength(1);
      expect(await h.ask("again")).toBe(NO_ANSWER_LINE);
      expect(h.requests, name).toHaveLength(1);
      expect(h.logs.at(-1)).toMatch(/model calls 0$/);
      expect(h.logs.at(-1)).toContain(`no answer (${reason}); `);
      await cleanUp();
    }
  });

  it("looks-first: a text without a lookup is dropped, and bob looks up the coming days itself", async () => {
    const [free, dentist] = ["Free.", "Dentist."].map((text) => ({ text }));
    const unknown = { calls: [["web_fetch", {}]] } as Said;
    const granted = (windowDays = 31) => ({
      policy: { limits: { ...fake.basePolicy().limits, task: { windowDays } } },
    });
    for (const [now, start, end, before, windowDays] of [
      ["2026-12-22T18:00:00Z", "2026-12-22T00:00:00-06:00", "2027-01-05T00:00:00-06:00", []],
      ["2026-12-22T18:00:00Z", "2026-12-22T00:00:00-06:00", "2026-12-23T00:00:00-06:00", [], 1],
      ["2026-10-27T18:00:00Z", "2026-10-27T00:00:00-05:00", "2026-11-09T00:00:00-06:00", [], 14],
      // Half past eleven at night, six days before the clock goes back.
      ["2026-10-27T04:30:00Z", "2026-10-26T00:00:00-05:00", "2026-11-09T00:00:00-06:00", [unknown]],
    ] as Array<[string, string, string, Step[], number?]>) {
      const steps = [...before, free as Said, dentist as Said, { text: "unread" }];
      const h = await harness(steps, { now: () => new Date(now), ...granted(windowDays) });
      expect(await h.ask("am I free tomorrow?")).toBe("Dentist.");
      expect(h.requests).toHaveLength(before.length + 2);
      const windows = h.google.map(({ url }) => [...url.searchParams.values()].slice(0, 2));
      expect(windows).toEqual(Array(3).fill([start, end]));
      const [looked, found] = h.requests.at(-1)?.messages.slice(-2) ?? [];
      const call = { function: { name: "calendar_events" } };
      expect(looked).toMatchObject({ role: "assistant", tool_calls: [call] });
      expect(found).toMatchObject({ role: "tool", content: expect.stringContaining("dentist") });
      expect(JSON.stringify(h.requests.at(-1))).not.toContain("Free.");
    }
    const h = await harness([{ calls: [LOOKUP] }, free as Said, { text: "unread" }]);
    expect(await h.ask("am I free tomorrow?")).toBe("Free.");
    expect(h.google).toHaveLength(1);
    // A one-day window on the day with 25 hours: the lookup is refused, and bob makes no other.
    const refused = await harness([free as Said, dentist as Said, { text: "unread" }], {
      now: () => new Date("2026-11-01T18:00:00Z"),
      ...granted(1),
    });
    expect(await refused.ask("am I free today?")).toBe("Dentist.");
    expect(refused.google).toHaveLength(0);
    expect(results(refused.requests[1])).toEqual([
      { error: expect.stringContaining("Not looked up") },
    ]);
  });

  it("recovers: refused, unknown and partial lookups go back to the model", async () => {
    const reply: Setup["reply"] = (req) =>
      req.url.pathname.includes("team-share") ? { status: 500 } : calendars(req);
    const vague: [string, unknown] = [
      "calendar_events",
      { ...DAY, end: "2026-12-24T00:00:00+24:00" },
    ];
    const calls: Said["calls"] = [vague, ["web_fetch", {}], ["calendar_event", { handle: "e" }]];
    const text = "Dentist. I could not read family.";
    // Room for two calendars after the first list, which asks for three.
    const limits = { ...fake.basePolicy().limits, task: { calendarPages: 5 } };
    const list = { calls: [["calendar_events", DAY]] } as Said;
    const calendars_read = ["assistant", "personal"];
    const events = [expect.objectContaining({ title: "dentist" })];
    const h = await harness([{ calls }, list, list, list, { text }], { reply, policy: { limits } });
    expect(await h.ask("tomorrow?")).toBe(text);
    expect(results(h.requests[4])).toEqual([
      { error: expect.stringContaining("Not looked up") },
      { error: "There is no such tool." },
      { error: expect.stringContaining("Not looked up") },
      { calendars_read, events, could_not_be_read: ["family"] },
      { calendars_read, events, left_out_by_the_limit: ["family"] },
      { error: "A limit prevented this lookup." },
    ]);
  });

  it("more-events: a list says so when Google has a further page and when rows are cut for room", async () => {
    const more = "There are more events than these. Ask for a shorter window.";
    const many = Array.from({ length: 40 }, (_, i) => event(`e${i}`, "x".repeat(200)));
    for (const [json, block] of [
      [{ items: [event("e1", "dentist")], nextPageToken: "p2" }, BLOCK],
      [{ items: many }, BLOCK.replace("16384", "8192")],
      [{ items: many.slice(0, 2) }, BLOCK],
    ] as const) {
      const h = await harness([{ calls: [LOOKUP] }, { text: "ok" }], {
        reply: () => ({ json }),
        block,
      });
      expect(await h.ask("tomorrow?")).toBe("ok");
      const [list] = results(h.requests[1]);
      const cut = list.events.length < json.items.length;
      expect(list.events.length).toBeGreaterThan(0);
      expect(cut).toBe(json.items.length === 40);
      expect(list.more).toBe(cut || "nextPageToken" in json ? more : undefined);
    }
  });

  it("bounded: a turn without an answer ends in one fixed line, and the next one works", async () => {
    for (const [each, reason, calls, lookups] of [
      [{ calls: [LOOKUP] }, "model call limit", 8, ", calendar_events 8"],
      [{ calls: Array(7).fill(LOOKUP) }, "lookup limit", 2, ", calendar_events 12"],
      ["hang", "time limit", 1, ""],
      [{ text: " \u202E " }, "empty answer", 2, ", calendar_events 1"],
      [{ text: "half an ans", finish: "length" }, "output limit", 1, ""],
    ] as Array<[Step | "hang", string, number, string]>) {
      const hanging = Promise.withResolvers<Said>();
      const step = each === "hang" ? () => hanging.promise : each;
      const h = await harness([...Array(calls).fill(step), { text: "fine" }], { turnMs: 1_500 });
      expect(await h.ask("loop"), reason).toBe(NO_ANSWER_LINE);
      expect(h.requests).toHaveLength(calls);
      expect(h.logs.at(-1)).toContain(`no answer (${reason}); `);
      expect(h.logs.at(-1)).toEndWith(`, model calls ${calls}${lookups}`);
      if (reason === "time limit") expect(h.requests[0]?.signal).toHaveProperty("aborted", true);
      hanging.resolve({ text: "late" });
      await h.ask("again");
      expect(h.sent.map((body) => body.content)).toEqual([NO_ANSWER_LINE, "fine"]);
    }
    // A list of three calendars: the time runs out in the first one, and it arrives during the send.
    const google = Promise.withResolvers<fake.FakeReply>();
    const send = Promise.withResolvers<number>();
    const step = { calls: [["calendar_events", DAY]] } as Said;
    const seams = { turnMs: 200, statuses: [send.promise], reply: () => google.promise };
    const h = await harness([step], seams);
    const asked = h.ask("tomorrow?");
    for (let n = 0; n < 1_000 && h.sent.length === 0; n += 1) await Bun.sleep(5);
    google.resolve({ json: { items: [] } });
    await Bun.sleep(50);
    send.resolve(200);
    expect(await asked).toBe(NO_ANSWER_LINE);
    expect(h.google).toHaveLength(1);
  }, 30_000);

  it("no-longer-current: a changed policy, a lost connection or an unverified DM sends nothing", async () => {
    const changed = fake.basePolicy({ ...GRANT, revision: 2 });
    for (const lose of [
      (h: Harness) => void writeGooglePolicy(h.hostRoot, changed),
      (h: Harness) => Object.assign(h.discord.shard, { status: Status.Connecting }),
      (h: Harness) => Object.assign(h.discord.client, { verifiedDmBot: undefined }),
    ]) {
      const answer = () => {
        lose(h);
        return { text: "too late" };
      };
      const h: Harness = await harness([{ calls: [LOOKUP] }, answer]);
      await h.ask("hi");
      expect(h.sent).toEqual([]);
      expect(h.logs.at(-1)).toContain("answered, not sent");
    }
    const h = await harness([{ calls: [LOOKUP] }]);
    h.receipts.state.down = true; // the broker ends a turn's authority without receipts
    expect(await h.ask("hi")).toBe(NO_ANSWER_LINE);
    expect(h.requests).toHaveLength(1);
    expect(h.logs.at(-1)).toContain("no answer (reads unavailable)");
  });

  it("resend: a failed send is repeated twice at most, with one nonce and one turn", async () => {
    const steps = [{ calls: [LOOKUP] }, { text: "once" }];
    const h = await harness(steps, { statuses: [500, 429, 500, 500] });
    await h.ask("hi");
    expect(h.sent.map((body) => body.content)).toEqual(["once", "once", "once"]);
    expect(new Set(h.sent.map((body) => body.nonce)).size).toBe(1);
    expect(h.requests).toHaveLength(2);
  });

  it("send-limit: a send whose response never ends is given up and repeated; typing is not", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = spyOn(AbortSignal, "timeout");
    spy.mockImplementation((ms) => real(ms === 10_000 ? 250 : ms));
    cleanups.push(() => spy.mockRestore());
    const steps = [{ calls: [LOOKUP] }, { text: "once" }];
    const h = await harness(steps, { stalls: 1, typingStatus: 429 });
    await h.ask("hi");
    expect(h.sent.map((body) => body.content)).toEqual(["once", "once"]);
    expect(h.logs.at(-1)).toContain("private turn ended: answered;");
    expect(h.urls.filter((url) => url === TYPING)).toHaveLength(1);
  });

  it("wire-text: common address forms arrive broken, before the cut; times and prices as written", async () => {
    const z = "\u200B";
    const hostile =
      "https://site.example/x, www.site.example or site.example\u0007; mail d@site.example <@1> <#2> <t:3:R> <:f:4> @everyone \u202Eo\u009Bk\u2066";
    const benign = "9:30 AM - 10:15 AM\n$12.50, 3.5 h, v1.2.3, 50%";
    const long = `${"x".repeat(1_788)} site.example`;
    const h = await harness([hostile, benign, long].flatMap((text) => [{ text }, { text }]));
    for (const question of ["1", "2", "3"]) await h.ask(question);
    expect(h.sent.map((body) => body.content)).toEqual([
      `https:${z}//site.${z}example/x, www.${z}site.${z}example or site.${z}example; mail d@${z}site.${z}example <${z}@${z}1> <${z}#2> <${z}t:3:R> <${z}:f:4> @${z}everyone ok`,
      benign,
      `${"x".repeat(1_788)} site.${z}examp…\n(This answer was cut here.)`,
    ]);
  });

  it("config: a wrong setting refuses by name and shows no value; one line says why answers are off", async () => {
    for (const [from, to, setting] of [
      ["model: local-a", "model: 7", "model"],
      ["model: local-a", 'model: "  "', "model"],
      ["context_window: 16384", "context_window: many", "context_window"],
      ["time_zone: America/Chicago", "time_zone: America/Nowhere", "time_zone"],
      ["family:", "Family:", "calendars"],
      [`family: ${FAMILY}`, "", "calendars"],
      [`family: ${FAMILY}`, "family: other@example.com", "calendars"],
      ["identity: receipts-a", "identity: ../a", "receipts_identity"],
      ["identity: receipts-a", "identity: operator-a", "receipts_identity"],
      ["identity: receipts-a", `identity: ${AGENT}`, "receipts_identity"],
      ["  model:", "  modle:", "modle"],
    ] as const) {
      const refused = await harness([], { block: BLOCK.replace(from, to) }).catch((e: Error) => e);
      const { message } = refused as Error;
      expect(message).toMatch(/^bob\.yaml "private_answers:" block/);
      expect(message).toContain(`"${setting}"`);
      expect(message).not.toMatch(/@|\.\.\/a|operator-a/);
    }
    for (const [setup, why] of [
      [{ block: "", policy: null }, undefined],
      [{ block: "" }, "bob.yaml has no private_answers block"],
      [{ policy: null }, "the agent has no Google policy"],
      [{ policy: { status: "revoked" } }, "the Google grant is not active"],
    ] as const) {
      const lines = (await harness([], setup)).logs.filter((line) => line.includes("private"));
      expect(lines).toEqual(why === undefined ? [] : [`[bob] private answers are off: ${why}`]);
    }
  });

  it("event-times: local weekday, date and times; all-day dates and the coming days are dates", () => {
    const when = (kind: string, start: string, end: string) => {
      const [from, to] = [start, end].map((value) => JSON.stringify({ [kind]: value }));
      return eventWhen(from, to, "America/Chicago");
    };
    expect(when("date", "2026-12-23", "2026-12-24")).toBe("Wed Dec 23, all day");
    expect(when("date", "2026-12-23", "2026-12-26")).toBe("Wed Dec 23 - Fri Dec 25, all day");
    expect(when("dateTime", "2026-12-24T01:00:00+01:00", "2026-12-24T07:30:00+01:00")).toBe(
      "Wed Dec 23, 6:00 PM - Thu Dec 24, 12:30 AM",
    );
    // The clock goes back at 2:00 AM on this day.
    expect(when("dateTime", "2026-11-01T06:30:00Z", "2026-11-01T08:30:00Z")).toBe(
      "Sun Nov 1, 1:30 AM - 2:30 AM",
    );
    // Half past midnight, six days before that change.
    const now = new Date("2026-10-26T05:30:00Z");
    expect(privateSystemText(now, "America/Chicago", ["family"], false)).toContain(
      "The coming days: Mon 2026-10-26 (today), Tue 2026-10-27 (tomorrow), Wed 2026-10-28, Thu 2026-10-29, Fri 2026-10-30, Sat 2026-10-31, Sun 2026-11-01, Mon 2026-11-02, Tue 2026-11-03, Wed 2026-11-04, Thu 2026-11-05, Fri 2026-11-06, Sat 2026-11-07, Sun 2026-11-08. A day",
    );
  });

  it("lookup-times: a boundary is a local time of the zone, whatever offset it has", async () => {
    const rows = [
      // A day of 25 hours, and one of 23.
      ["2026-11-01T00:00:00-06:00", "2026-11-02T00:00:00-06:00", "-05:00", "-06:00"],
      ["2027-03-14T00:00:00-06:00", "2027-03-15T00:00:00-06:00", "-06:00", "-05:00"],
      // From a time that occurs twice, and from one that the clock skips.
      ["2026-11-01T01:30:00", "2026-11-01T02:00:00", "-05:00", "-06:00"],
      ["2027-03-14T02:30:00", "2027-03-14T04:00:00", "-06:00", "-05:00"],
      ["1800-01-01T00:00:00", "1800-01-02T00:00:00", "-05:50", "-05:50"],
      ["2026-12-23T00:00:00Z", "2026-12-23T23:59:59Z", "-06:00", "-06:00"],
    ];
    const calendar = "family";
    const calls = rows.map(([start, end]) => ["calendar_events", { start, end, calendar }]);
    const h = await harness([{ calls } as Said, { text: "ok" }]);
    await h.ask("when?");
    // Google's query begins with timeMin and timeMax.
    const read = h.google.map(({ url }) => [...url.searchParams.values()].slice(0, 2));
    const local = (value: string) => value.slice(0, 19);
    expect(read).toEqual(rows.map(([from, to, a, b]) => [local(from) + a, local(to) + b]));
  });
});
