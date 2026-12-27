// bob#613: the BUILT `bob talk` under Node, the runtime bob ships on, for test/shell/talk-613.test.ts.
// The terminal, the policy, the broker, the model's HTTP and, on macOS, the locks are real.
// Google and the receipt store are fakes.
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { googleBrokerServices } from "../../../dist/shell/google-broker/credentials.js";
import {
  keychainEntryName,
  memoryKeychain,
  Secret,
} from "../../../dist/shell/google-broker/keychain.js";
import { googlePolicyPath } from "../../../dist/shell/google-broker/policy.js";
import { createPrivateAnswers } from "../../../dist/shell/private-answers.js";
import { DEFAULT_PROVIDER_REGISTRY } from "../../../dist/shell/provider-registry.js";
import { runTalk } from "../../../dist/shell/talk.js";
import * as fake from "../../shell/google-fake-478.ts";

const { root, port, idleMs, turnMs, mails, title, googleMs, badToken } = JSON.parse(
  process.env.BOB_TALK_TEST,
);
const hostRoot = join(root, "host");

// Files with which the test changes things during a talk.
const later = join(root, "later-ms"); // how far the clock is ahead, for a grant's expiry
const swapPolicy = (file) => {
  if (existsSync(join(root, file))) {
    copyFileSync(join(root, file), googlePolicyPath(hostRoot, fake.AGENT));
  }
};
// The test shortens two limits: the ten minutes of waiting here, and a question's time (`turnMs`).
const { setTimeout: timer } = globalThis;
globalThis.setTimeout = (work, ms, ...rest) =>
  timer(work, ms === 600_000 && idleMs !== undefined ? idleMs : ms, ...rest);
const now = Date.now;
Date.now = () => now() + (existsSync(later) ? Number(readFileSync(later, "utf8")) : 0);

const [start, end] = ["15:00", "15:30"].map((t) => ({ dateTime: `2026-12-23T${t}:00Z` }));
const google = fake.fakeGoogle(async (req) => {
  if (googleMs !== undefined) {
    writeFileSync(join(root, "asked-google"), "");
    await sleep(googleMs);
  }
  return req.url.pathname.startsWith("/gmail/")
    ? fake.mailbox(mails)(req)
    : { json: { items: [{ id: "e1", summary: title, start, end }] } };
});
// bob's own token code, with a refresh token that is `badToken`.
const keychain = memoryKeychain();
keychain.state.unavailable = badToken === "unreadable";
if (badToken === "refused") {
  keychain.entries.set(keychainEntryName(fake.AGENT, "calendar"), new Secret("1//fixture"));
}
const { egress } = fake.fakeEgress(() => ({ status: 400, json: { error: "invalid_grant" } }));
const withoutToken = googleBrokerServices({
  ...{ hostRoot, agent: fake.AGENT, keychain: keychain.store, egress },
});
const receipts = fake.memoryReceipts("receipts-a");
const openServices = async () => {
  swapPolicy("policy-at-open.json");
  const services = badToken ? withoutToken : google.services;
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
  writeFileSync(join(root, "admissions.json"), JSON.stringify({ tokens: tokens.size, live }));
});

const row = DEFAULT_PROVIDER_REGISTRY.find("ollama");
const registry = { find: () => ({ ...row, endpoint: `http://127.0.0.1:${port}/v1` }) };
process.exit(
  await runTalk({
    name: fake.AGENT,
    agentsRoot: join(root, "agents"),
    hostRoot,
    answers: (options) => {
      const today = () => new Date("2026-12-22T18:00:00Z");
      const more = { registry, openServices, now: today, turnMs };
      const serve = createPrivateAnswers({ ...options, ...more });
      return (admission, text, { send, typing }) => {
        countLive();
        admissions.push(admission);
        tokens.add(admission.activeAdmission());
        const late = (...answer) => {
          swapPolicy("policy-before-answer.json");
          return send(...answer);
        };
        return serve(admission, text, { send: late, typing });
      };
    },
    // `bob talk` refuses other systems; the tests that need no lock run there too.
    ...(process.platform === "darwin" ? {} : { lock: () => {} }),
  }),
);
