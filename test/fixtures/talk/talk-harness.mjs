// bob#613: the BUILT `bob talk` under Node, the runtime bob ships on, for test/shell/talk-613.test.ts.
// The terminal, the policy, the broker, the model's HTTP and, on macOS, the locks are real.
// Google and the receipt store are fakes.
import childProcess from "node:child_process";
import { closeSync, copyFileSync, existsSync, openSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileTokens, googleBrokerServices } from "../../../dist/shell/google-broker/credentials.js";
import {
  keychainEntryName,
  memoryKeychain,
  Secret,
} from "../../../dist/shell/google-broker/keychain.js";
import { googlePolicyPath, readGooglePolicy } from "../../../dist/shell/google-broker/policy.js";
import { createPrivateAnswers } from "../../../dist/shell/private-answers.js";
import { DEFAULT_PROVIDER_REGISTRY } from "../../../dist/shell/provider-registry.js";
import { runTalk } from "../../../dist/shell/talk.js";
import * as fake from "../../shell/google-fake-478.ts";

const { root, port, idleMs, turnMs, mails, title, googleMs, badToken, tokenHeld, noFileLeft } =
  JSON.parse(process.env.BOB_TALK_TEST);
const hostRoot = join(root, "host");
// Node gives this one to every program it starts, unless told otherwise. Set here, it is not for Node.
process.env.NODE_V8_COVERAGE = join(root, "coverage");

if (noFileLeft) {
  // Node starts the program while this process has all the files open that it may open.
  const { spawn } = childProcess;
  childProcess.spawn = (...args) => {
    const held = [];
    try {
      for (;;) held.push(openSync("/dev/null"));
    } catch {}
    try {
      return spawn(...args);
    } finally {
      for (const file of held) closeSync(file);
    }
  };
  syncBuiltinESMExports();
}

// Files with which the test changes things during a talk.
const swapPolicy = (file) => {
  if (existsSync(join(root, file))) {
    copyFileSync(join(root, file), googlePolicyPath(hostRoot, fake.AGENT));
  }
};
// The test shortens two limits: the ten minutes of waiting here, and a question's time (`turnMs`).
const { setTimeout: timer } = globalThis;
globalThis.setTimeout = (work, ms, ...rest) =>
  timer(work, ms === 600_000 && idleMs !== undefined ? idleMs : ms, ...rest);

const [start, end] = ["15:00", "15:30"].map((t) => ({ dateTime: `2026-12-23T${t}:00Z` }));
const answer = async (url) => {
  if (googleMs !== undefined) {
    writeFileSync(join(root, "asked-google"), "");
    await sleep(googleMs);
  }
  return url.pathname.startsWith("/gmail/")
    ? fake.mailbox(mails)({ url })
    : { json: { items: [{ id: "e1", summary: title, start, end }] } };
};
// bob's own token code asks this Google for its tokens; `badToken` says what is wrong with them.
const BAD_TOKENS = {
  refused: { status: 400, json: { error: "invalid_grant" } },
  "answered with 401": { status: 401 },
  "answered with 500": { status: 500 },
  // Only both together say that the refresh token is of no use any more.
  "answered with 400 and another error": { status: 400, json: { error: "invalid_request" } },
  "answered with 500 and invalid_grant": { status: 500, json: { error: "invalid_grant" } },
  "answered with nonsense": { json: { access_token: 5 } },
};
let issued = 0;
const google = fake.fakeEgress(async ({ url, headers }) => {
  if (url === fake.TOKEN_URL) {
    while (tokenHeld && !existsSync(join(root, "token-go"))) await sleep(20);
    // What a revoke does while Google has the request.
    swapPolicy("policy-at-answer.json");
    issued += 1;
    const json = { access_token: `access-${issued}`, expires_in: 3599 };
    // The answer is on its way; the talk has not cached its token yet.
    writeFileSync(join(root, "token-answered"), "");
    return BAD_TOKENS[badToken] ?? { json };
  }
  const withdrawn = badToken === "withdrawn" && headers.authorization === "Bearer access-1";
  return withdrawn ? { status: 401 } : answer(new URL(url));
});
const { entries, state, store } = memoryKeychain();
state.unavailable = badToken === "unreadable";
for (const service of ["calendar", "gmail"]) {
  if (badToken === "missing" || badToken === `missing for ${service}`) continue;
  entries.set(keychainEntryName(fake.AGENT, service), new Secret("1//fixture"));
}
const read = (...entry) => {
  swapPolicy("policy-at-token.json");
  return store.read(...entry);
};
const granted = readGooglePolicy(hostRoot, fake.AGENT);
/** Set by `runTalk`'s answers: what to do when Google gives no access. */
let accessEnded = () => {};
// A token in the grant's own file wins over the keychain, as in production.
const keychain = fileTokens(hostRoot, fake.AGENT) ?? { ...store, read };
const { calendar, gmail } = googleBrokerServices({
  hostRoot,
  granted,
  keychain,
  egress: google.egress,
  accessEnded: () => accessEnded(),
});
/** Puts the grant back that a question found changed. */
const putBack = () => swapPolicy("policy-back.json");
// After a request, before the broker looks at the grant again.
const restoring = (build) => () => ({
  request: (input) => build().request(input).finally(putBack),
});
const services = { calendar: restoring(calendar), gmail: restoring(gmail) };
const receipts = fake.memoryReceipts(({ kind }) => {
  if (kind === "intent") swapPolicy("policy-at-intent.json");
  else putBack();
});
const openServices = async () => {
  swapPolicy("policy-at-open.json");
  // Puts it back soon; the display does so too.
  setImmediate(putBack);
  return { services, receipts: receipts.store };
};

// Each question's admission, and how many earlier ones were still live when the next one came.
const admissions = [];
const tokens = new Set();
const live = [];
const countLive = () =>
  live.push(admissions.filter((admission) => admission.activeAdmission() !== undefined).length);
process.on("exit", () => {
  countLive();
  const asked = google.seen.map(({ url }) => new URL(url).pathname);
  writeFileSync(join(root, "seen.json"), JSON.stringify({ tokens: tokens.size, live, asked }));
});

const row = DEFAULT_PROVIDER_REGISTRY.find("ollama");
const registry = { find: () => ({ ...row, endpoint: `http://127.0.0.1:${port}/v1` }) };
process.exit(
  await runTalk({
    name: fake.AGENT,
    agentsRoot: join(root, "agents"),
    hostRoot,
    answers: (options) => {
      accessEnded = options.accessEnded ?? (() => {});
      const today = () => new Date("2026-12-22T18:00:00Z");
      const more = { registry, openServices, now: today, turnMs };
      const serve = createPrivateAnswers({ ...options, ...more });
      return (admission, question, show) => {
        countLive();
        admissions.push(admission);
        tokens.add(admission.activeAdmission());
        return serve(admission, question, (text) => {
          putBack();
          show(text);
        });
      };
    },
    // `bob talk` refuses other systems; the tests that need no lock run there too.
    ...(process.platform === "darwin" ? {} : { lock: () => {} }),
    egress: google.egress,
  }),
);
