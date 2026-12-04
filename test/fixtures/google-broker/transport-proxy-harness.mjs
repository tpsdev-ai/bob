// bob#478 stage 2: the Google transport's proxy refusal under Node, the runtime
// bob ships on. Loads the BUILT transport (argv[2]) and reports, as ONE JSON
// line, what a request through the broker transport and a token-endpoint POST
// did with no proxy variable set and with each one set in turn in the real
// process.env, which the transport reads on every request. The fetch is a
// counting fake: nothing here reaches a network.
import { pathToFileURL } from "node:url";

const transport = await import(pathToFileURL(process.argv[2]).href);
const { bearerTransport, GOOGLE_TOKEN_ENDPOINT, sendToGoogle } = transport;
const PROXY_VARIABLES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
];

const counter = { calls: 0 };
const egress = {
  fetch: async () => {
    counter.calls += 1;
    return { status: 200, body: null };
  },
};
// Built once, before any variable is set: the check must run per request.
const broker = bearerTransport(egress, async () => ({ reveal: () => "ya29.harness" }));

async function attempt() {
  const outcomes = [];
  for (const send of [
    () =>
      broker.request({
        method: "GET",
        url: "https://gmail.googleapis.com/gmail/v1/users/me/messages",
        redirect: "error",
      }),
    () =>
      sendToGoogle(egress, {
        method: "POST",
        url: GOOGLE_TOKEN_ENDPOINT,
        form: new URLSearchParams({ grant_type: "refresh_token" }),
      }),
  ]) {
    try {
      await send();
      outcomes.push("sent");
    } catch (err) {
      outcomes.push(err?.code === "GOOGLE_TRANSPORT_PROXY_REFUSED" ? "refused" : "other");
    }
  }
  return outcomes;
}

const report = { runtime: `node ${process.version}`, control: undefined, cases: {} };
counter.calls = 0;
report.control = { outcomes: await attempt(), fetches: counter.calls };
for (const name of PROXY_VARIABLES) {
  counter.calls = 0;
  process.env[name] = "http://proxy.example:3128";
  process.env.NO_PROXY = "*";
  const outcomes = await attempt();
  delete process.env[name];
  delete process.env.NO_PROXY;
  report.cases[name] = { outcomes, fetches: counter.calls };
}
process.stdout.write(`${JSON.stringify(report)}\n`);
