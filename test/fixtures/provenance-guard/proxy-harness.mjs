// bob#478: the provenance guard's proxy refusal under Node, the runtime bob
// ships on. Loads the BUILT guard (argv[2]), installs it on a fake runtime with
// a keyless loopback row, and reports, as ONE JSON line, what each verb did
// with no proxy variable set and with each one set in turn.
import { pathToFileURL } from "node:url";

const guard = await import(pathToFileURL(process.argv[2]).href);
const {
  installProvenanceGuard,
  MODEL_RUNTIME_VERBS,
  PRIVATE_MODEL_UNAVAILABLE,
  PROVIDER_OPERATIONS,
  PROXY_VARIABLES,
  ProvenanceTag,
} = guard;

const ENDPOINT = "http://127.0.0.1:11434/v1";
const model = { provider: "local-a", baseUrl: ENDPOINT, id: "m", api: "openai-completions" };

// The provider stores the guard reads, empty.
function fakeModels() {
  const models = {
    providers: new Map(),
    async complete(model, context, options) {
      return this.stream(model, context, options).result();
    },
    async completeSimple(model, context, options) {
      return this.streamSimple(model, context, options).result();
    },
  };
  const { request, refused, storage, lookup, other } = PROVIDER_OPERATIONS.models;
  for (const name of [...request, ...refused, ...storage, ...lookup, ...other])
    models[name] = () => undefined;
  return models;
}

function fakeRuntime() {
  const runtime = { transport: 0, models: fakeModels() };
  for (const field of [
    ...PROVIDER_OPERATIONS.stores.providers,
    ...PROVIDER_OPERATIONS.stores.configs,
  ]) {
    runtime[field] = new Map();
  }
  for (const name of MODEL_RUNTIME_VERBS.notTransport) runtime[name] = () => undefined;
  runtime.stream = () => {
    runtime.transport += 1;
    return { result: async () => ({ stopReason: "stop" }) };
  };
  runtime.streamSimple = () => {
    runtime.transport += 1;
    return { result: async () => ({ stopReason: "stop" }) };
  };
  runtime.streamDeferred = () => {
    runtime.transport += 1;
    return { result: async () => ({ stopReason: "stop" }) };
  };
  runtime.fetchDeferred = async () => {
    runtime.transport += 1;
  };
  runtime.cancelDeferred = async () => {
    runtime.transport += 1;
  };
  return runtime;
}

async function verbs() {
  const runtime = fakeRuntime();
  const tag = new ProvenanceTag();
  tag.write("private", "google-read");
  installProvenanceGuard(runtime, {
    tag,
    binding: {
      rows: [{ runtime: "local-a", auth: { kind: "none" }, endpoint: ENDPOINT }],
      model: "m",
      ratified: [],
    },
  });
  const outcomes = [];
  for (const verb of ["streamSimple", "stream", "streamDeferred"]) {
    const message = await runtime[verb](model, {}, {}).result();
    outcomes.push(
      String(message?.errorMessage ?? "").includes(PRIVATE_MODEL_UNAVAILABLE) ? "refused" : "sent",
    );
  }
  for (const verb of ["fetchDeferred", "cancelDeferred"]) {
    outcomes.push(
      await runtime[verb](model, "h", {}).then(
        () => "sent",
        (err) => (err?.code === PRIVATE_MODEL_UNAVAILABLE ? "refused" : "other"),
      ),
    );
  }
  return { outcomes, transport: runtime.transport };
}

for (const name of PROXY_VARIABLES) delete process.env[name];
const report = { runtime: `node ${process.version}`, control: await verbs(), cases: {} };
for (const name of PROXY_VARIABLES) {
  process.env[name] = "http://127.0.0.1:3128";
  report.cases[name] = await verbs();
  delete process.env[name];
}
process.stdout.write(`${JSON.stringify(report)}\n`);
