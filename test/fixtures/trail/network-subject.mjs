import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { channel } from "node:diagnostics_channel";
import { Resolver } from "node:dns/promises";
import { once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { Agent, buildConnector, request as undiciRequest } from "undici";
import { WebSocket, WebSocketServer } from "ws";

const { openTrail } = await import(process.env.TRAIL_MODULE);

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

/** Unlike `once` it does not fail when an error comes first. */
const closed = (emitter) => new Promise((resolve) => emitter.once("close", resolve));

async function startHttpServer(onRequest) {
  const server = http.createServer(onRequest);
  // What the program read and wrote on each connection, as the server has it.
  const carried = [];
  server.on("connection", (socket) =>
    socket.on("close", () => carried.push([socket.bytesWritten, socket.bytesRead])),
  );
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
    carried,
    close: async () => {
      server.closeIdleConnections();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function unusedPort() {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

async function httpGetErr(url) {
  return await new Promise((resolve) => {
    const req = http.get(url);
    req.on("error", (err) => resolve(err.code));
  });
}

async function fetchErr(url) {
  try {
    await fetch(url);
    return undefined;
  } catch (err) {
    return err?.cause?.code ?? err?.code;
  }
}

function runSyncCatch(fn) {
  try {
    return { ok: true, out: fn() };
  } catch (err) {
    return {
      ok: false,
      code: err?.code ?? null,
      status: err?.status ?? null,
      signal: err?.signal ?? null,
    };
  }
}

async function runProgramSuite() {
  const asyncResults = [];
  for (const args of [
    ["-e", "process.exit(0)"],
    ["-e", "process.exit(3)"],
    ["-e", "process.kill(process.pid, 'SIGTERM')"],
  ]) {
    const child = spawn(process.execPath, args);
    const [code, signal] = await once(child, "exit");
    asyncResults.push({ code, signal });
  }
  const missingAsync = await new Promise((resolve) => {
    const child = spawn("no-such-program-bob-625");
    child.on("error", (err) => resolve({ code: err?.code ?? null }));
  });
  asyncResults.push(missingAsync);

  const syncResults = [
    spawnSync(process.execPath, ["-e", "process.exit(0)"]),
    spawnSync(process.execPath, ["-e", "process.exit(3)"]),
    spawnSync(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]),
    spawnSync("no-such-program-bob-625"),
  ].map((r) => ({
    status: r.status ?? null,
    signal: r.signal ?? null,
    code: r.error?.code ?? null,
  }));

  const execFileResults = [
    runSyncCatch(() =>
      execFileSync(process.execPath, ["-e", "process.stdout.write('ok')"], { encoding: "utf8" }),
    ),
    runSyncCatch(() => execFileSync(process.execPath, ["-e", "process.exit(3)"])),
    runSyncCatch(() =>
      execFileSync(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"]),
    ),
    runSyncCatch(() => execFileSync("no-such-program-bob-625")),
  ];

  const sigCmd = `exec ${JSON.stringify(process.execPath)} -e "process.kill(process.pid, 'SIGTERM')"`;
  const execResults = [
    runSyncCatch(() => execSync("printf ok", { encoding: "utf8" })),
    runSyncCatch(() => execSync("exit 3")),
    runSyncCatch(() => execSync(sigCmd)),
    runSyncCatch(() => execSync("no-such-program-bob-625", { stdio: "pipe" })),
  ];

  // What a caller gives is looked at as often as before, and what it throws comes out.
  let reads = 0;
  const counting = {
    get shell() {
      reads += 1;
      return false;
    },
  };
  let looks = 0;
  const look =
    (trap) =>
    (...args) => {
      looks += 1;
      return Reflect[trap](...args);
    };
  const traps = Object.fromEntries(
    ["get", "has", "ownKeys", "getOwnPropertyDescriptor", "getPrototypeOf"].map((trap) => [
      trap,
      look(trap),
    ]),
  );
  const watched = new Proxy({}, traps);
  const readResults = [counting, watched].map((options) => [
    spawnSync(process.execPath, ["-e", ""], options).status,
    runSyncCatch(() => execFileSync(process.execPath, ["-e", ""], options)).ok,
    runSyncCatch(() => execSync("exit 0", options)).ok,
  ]);
  const lookedAt = [reads, looks];
  looks = 0;
  const status = { get: () => look("get")({ status: 0 }, "status") };
  const values = [null, 5, new Error("own"), { status: 0 }];
  values.push(Object.defineProperty({}, "status", status), new Proxy({}, traps));
  const thrown = values.map((value) => {
    const options = {
      get cwd() {
        throw value;
      },
    };
    return [
      () => spawnSync(process.execPath, ["-e", ""], options),
      () => execFileSync(process.execPath, ["-e", ""], options),
      () => execSync("exit 0", options),
    ].map((start) => {
      try {
        start();
        return "nothing thrown";
      } catch (error) {
        return error === value;
      }
    });
  });
  const programs = { asyncResults, syncResults, execFileResults, execResults };
  return {
    shapes: [spawnSync, execFileSync, execSync].map((call) => [call.name, call.length]),
    ...programs,
    readResults,
    lookedAt,
    thrown,
    looks,
  };
}

/** The request lines in the trail's file, once there is one. */
let trailFile;
const reqLines = () =>
  trailFile === undefined ? 0 : readFileSync(trailFile, "utf8").split('"k":"req"').length - 1;
/** The lines that a request added while its handler had the connection, and until it closed. */
const handedOver = [];

/** What a program sees of a 101 answer, with its `upgrade` handler there or not. */
async function probe101(port, handler) {
  const events = [];
  const before = reqLines();
  let kept = null;
  let during;
  let after;
  const upgraded = (_response, socket) => {
    events.push("upgrade");
    during = reqLines() - before;
    kept = socket;
  };
  const req = http.get(`http://127.0.0.1:${port}/upgrade`, { agent: false });
  req.once("close", () => {
    after = reqLines() - before;
  });
  req.on("socket", (socket) => socket.on("close", () => events.push("socket closed")));
  if (handler === "there" || handler === "removed") req.on("upgrade", upgraded);
  req.on("finish", () => {
    if (handler === "removed") req.off("upgrade", upgraded);
    if (handler === "late") req.on("upgrade", upgraded);
  });
  req.on("response", (res) => events.push(`response ${res.statusCode}`));
  req.on("error", (err) => events.push(`error ${err?.code}`));
  // Node ends the connection itself when no handler is there; with one it stays open.
  await Promise.race([closed(req), settle(1_000)]);
  await settle();
  const open = kept?.destroyed === false;
  if (kept !== null) handedOver.push([during, after]);
  kept?.destroy();
  return { handler, events, open };
}

const HANDLERS = ["none", "there", "removed", "late"];

async function probeAll101(port) {
  const seen = [];
  for (const handler of HANDLERS) seen.push(await probe101(port, handler));
  await settle();
  return seen;
}

async function scenarioA() {
  openTrail({ agent: "agent-a" });
  const counted = [];
  const { server, port, close } = await startHttpServer((req, res) => {
    const st = req.method === "POST" ? 201 : req.method === "DELETE" ? 204 : 200;
    counted.push({ m: req.method, st });
    req.resume();
    res.writeHead(st);
    res.end("ok");
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (ws) => {
    counted.push({ m: "GET", st: 101 });
    ws.on("message", (data) => ws.send(data));
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    const r1 = await fetch(`${base}/fetch`);
    await r1.text();

    const r2 = await undiciRequest(`${base}/undici`, { method: "POST", body: "hi" });
    await r2.body.dump();

    await new Promise((resolve, reject) => {
      const r3 = http.request(`${base}/http`, { method: "DELETE", agent: false }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      r3.on("error", reject);
      r3.end();
    });

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await once(ws, "open");
    ws.send("ping");
    await once(ws, "message");
    ws.close();
    await once(ws, "close");

    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ port, counted }));
  } finally {
    wss.close();
    await close();
  }
}

async function scenarioB() {
  openTrail({ agent: "agent-a" });
  const port = await unusedPort();
  const httpRefused = await httpGetErr(`http://127.0.0.1:${port}/one`);
  const httpDns = await httpGetErr("http://no-such-host.invalid/two");
  const fetchRefused = await fetchErr(`http://127.0.0.1:${port}/three`);
  const fetchDns = await fetchErr("http://no-such-host.invalid/four");
  await new Promise((resolve) => setTimeout(resolve, 20));
  console.log(JSON.stringify({ port, httpRefused, httpDns, fetchRefused, fetchDns }));
}

async function scenarioC() {
  openTrail({ agent: "agent-a" });
  let sawWait = () => {};
  let sawFetchWait = () => {};
  const waited = new Promise((resolve) => {
    sawWait = resolve;
  });
  const fetchWaited = new Promise((resolve) => {
    sawFetchWait = resolve;
  });
  const pending = [];
  const { port, close } = await startHttpServer((req, res) => {
    if (req.url === "/wait") {
      pending.push(res);
      sawWait();
      return;
    }
    if (req.url === "/wait-fetch") {
      pending.push(res);
      sawFetchWait();
      return;
    }
    res.end("ok");
  });
  try {
    const pre = new AbortController();
    pre.abort();
    await new Promise((resolve) => {
      const req = http.get("http://secret-word.invalid/secret", { signal: pre.signal });
      req.on("error", resolve);
    });

    const agent = new http.Agent({ keepAlive: false });
    await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/ok`, { agent }, (res) => {
        res.resume();
        res.on("end", resolve);
      });
      req.on("error", reject);
    });

    const acHttp = new AbortController();
    const waitReq = http.get(`http://127.0.0.1:${port}/wait`, { agent, signal: acHttp.signal });
    const httpErr = new Promise((resolve) => waitReq.on("error", resolve));
    await waited;
    acHttp.abort();
    await httpErr;

    const acFetch = new AbortController();
    const fetchErrPromise = fetch(`http://127.0.0.1:${port}/wait-fetch`, {
      signal: acFetch.signal,
    }).catch((err) => err?.code);
    await fetchWaited;
    acFetch.abort();
    await fetchErrPromise;

    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ port }));
  } finally {
    for (const res of pending) res.destroy();
    await close();
  }
}

async function scenarioD() {
  const trail = openTrail({ agent: "agent-a" });
  const { port, carried, close } = await startHttpServer((_req, res) => {
    res.end("ok");
  });
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const get = () =>
    new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/ka`, { agent }, (res) => {
        res.resume();
        res.on("end", () => setImmediate(resolve));
      });
      req.on("error", reject);
      // A request keeps the number that the turn had when it was made.
      if (trail.openTurn !== undefined) trail.openTurn.n += 100;
    });
  try {
    await trail.runInTurn({ n: 7 }, get);
    await trail.runInTurn({ n: 8 }, get);
    await get();
    agent.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ port, carried }));
  } finally {
    agent.destroy();
    await close();
  }
}

async function scenarioE() {
  openTrail({ agent: "agent-a" });
  const dir = mkdtempSync(join(tmpdir(), "bob-unix-"));
  const sockPath = join(dir, "s.sock");
  const server = net.createServer((sock) => {
    sock.end("hi");
  });
  await new Promise((resolve) => server.listen(sockPath, resolve));
  try {
    const client = net.createConnection(sockPath);
    client.resume();
    await once(client, "close");
    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ sockPath }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioF() {
  openTrail({ agent: "agent-a" });
  const marker = "marker-word-918";
  const { port, close } = await startHttpServer((req, res) => {
    req.resume();
    req.on("end", () => res.end("ok"));
  });
  const dir = mkdtempSync(join(tmpdir(), `dir-${marker}-`));
  const prog = join(dir, `prog-${marker}.sh`);
  writeFileSync(prog, "#!/bin/sh\nexit 0\n");
  chmodSync(prog, 0o755);
  try {
    await new Promise((resolve, reject) => {
      const req = http.request(
        `http://${marker}:pass-${marker}@127.0.0.1:${port}/${marker}/p?q=${marker}`,
        { method: "POST", headers: { "x-marker": marker }, agent: false },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
      req.end(`body-${marker}`);
    });
    const res = await fetch(`http://127.0.0.1:${port}/${marker}?k=${marker}`, {
      method: "POST",
      headers: { "x-marker": marker },
      body: `body-${marker}`,
    });
    await res.text();

    const child = spawn(prog, [`arg-${marker}`], { cwd: dir });
    await once(child, "exit");
    spawnSync(prog, [`arg-${marker}`], { cwd: dir });
    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ port, marker }));
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function scenarioG() {
  const before = await runProgramSuite();
  openTrail({ agent: "agent-a" });
  const after = await runProgramSuite();
  await new Promise((resolve) => setImmediate(resolve));
  console.log(JSON.stringify({ before, after }));
}

async function scenarioH() {
  const server = net.createServer((sock) => {
    sock.once("data", () => {
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: test\r\n\r\n",
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const before101 = await probeAll101(port);
    trailFile = openTrail({ agent: "agent-a" }).path;
    const after101 = await probeAll101(port);
    const uncaughtCode = await new Promise((resolve) => {
      process.once("uncaughtException", (err) => resolve(err?.code ?? null));
      spawn("no-such-program-bob-625");
    });
    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ port, before101, after101, uncaughtCode, handedOver }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function scenarioI() {
  openTrail({ agent: "agent-a" });
  const { port, close } = await startHttpServer((req, res) => {
    if (req.url !== "/wait") res.write("first part");
  });
  const base = `http://127.0.0.1:${port}`;
  const failed = (req) => new Promise((resolve) => req.on("error", (err) => resolve(err.code)));
  try {
    // An encrypted connection to a server that does not encrypt.
    await failed(https.get(`https://127.0.0.1:${port}/`, { agent: false }));
    await settle();
    // Given up with an error of the program's own, before and after the answer.
    const waiting = http.get(`${base}/wait`, { agent: false });
    waiting.on("socket", (socket) =>
      socket.on("connect", () => waiting.destroy(new Error("no code"))),
    );
    await failed(waiting);
    await settle();
    const answered = http.get(`${base}/part`, { agent: false });
    const [response] = await once(answered, "response");
    response.on("error", () => {});
    answered.on("error", () => {});
    answered.destroy(new Error("no code"));
    await settle();
    await fetch(`${base}/wait`, { signal: AbortSignal.timeout(200) }).catch(() => {});
    await settle();
    console.log(JSON.stringify({ port }));
  } finally {
    await close();
  }
}

async function scenarioJ() {
  openTrail({ agent: "agent-a" });
  const dir = mkdtempSync(join(tmpdir(), "bob-no-socket-"));
  await new Promise((resolve) => net.connect(join(dir, "s.sock")).on("error", resolve));
  const port = await unusedPort();
  await new Promise((resolve) => net.connect(port, "localhost").on("error", resolve));
  net
    .connect(1, "127.0.0.1")
    .on("error", () => {})
    .destroy(new Error("given up first"));
  await settle();
  rmSync(dir, { recursive: true, force: true });

  const stop = new AbortController();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    signal: stop.signal,
  });
  child.on("error", () => {});
  await once(child, "spawn");
  stop.abort();
  await once(child, "exit");
  console.log(JSON.stringify({ port }));
}

async function scenarioK() {
  // A second trail in one process takes over from the first.
  openTrail({ agent: "agent-b" });
  openTrail({ agent: "agent-a" });
  const port = await unusedPort();
  await new Promise((resolve) => net.connect(port, "127.0.0.1").on("error", resolve));
  const tell = (name, message) => channel(name).publish(message);
  // A message of another shape ends nothing.
  for (const name of ["undici:request:headers", "net.client.socket", "child_process"])
    tell(name, {});
  spawnSync(process.execPath, ["-e", ""]);
  await once(spawn(process.execPath, ["-e", ""]), "exit");
  await settle();
  console.log(JSON.stringify({ port }));
}

async function scenarioL() {
  const trail = openTrail({ agent: "agent-a" });
  let onSawRequest = () => {};
  let pendingRes = null;
  const { port, close } = await startHttpServer((_req, res) => {
    pendingRes = res;
    onSawRequest();
  });
  const cleanup = { child: null, sock: null };
  try {
    const startThree = async () => {
      const seen = new Promise((resolve) => {
        onSawRequest = resolve;
      });
      const fetchPromise = fetch(`http://127.0.0.1:${port}/turn`);
      const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
      const sock = net.connect(port, "127.0.0.1");
      cleanup.child = child;
      cleanup.sock = sock;
      // The steps keep the number that the turn had when they began.
      trail.openTurn.n += 1;
      await Promise.all([seen, once(child, "spawn"), once(sock, "connect")]);
      return { fetchPromise, child, sock };
    };
    const endThree = async ({ fetchPromise, child, sock }) => {
      pendingRes.writeHead(200, { connection: "close" });
      pendingRes.end("ok");
      pendingRes = null;
      const res = await fetchPromise;
      await res.text();
      await settle();
      child.stdin.end();
      await once(child, "exit");
      cleanup.child = null;
      sock.destroy();
      await once(sock, "close");
      cleanup.sock = null;
    };

    const first = await trail.runInTurn({ n: 7 }, startThree);
    await trail.runInTurn({ n: 8 }, () => endThree(first));
    await settle();

    trail.sessionTurn = { n: 9 };
    const second = await startThree();
    trail.sessionTurn = { n: 10 };
    await endThree(second);
    trail.sessionTurn = undefined;
    await settle();

    trail.runInTurn({ n: 7 }, () => spawnSync(process.execPath, ["-e", ""]));
    console.log(JSON.stringify({ port }));
  } finally {
    pendingRes?.destroy();
    if (cleanup.child && cleanup.child.exitCode === null && cleanup.child.signalCode === null) {
      cleanup.child.kill("SIGKILL");
    }
    if (cleanup.sock && !cleanup.sock.destroyed) cleanup.sock.destroy();
    await close();
  }
}

async function scenarioM() {
  const copies = [spawnSync, execFileSync, execSync];
  const trail = openTrail({ agent: "agent-a" });
  const kinds = (text) =>
    text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).k);
  // What the file holds while a program runs: one that bob waits for reads it itself.
  const read = "process.stdout.write(require('node:fs').readFileSync(process.argv[1]))";
  const args = ["-e", read, trail.path];
  const waited = kinds(spawnSync(process.execPath, args, { encoding: "utf8" }).stdout);
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  await once(child, "spawn");
  const running = kinds(readFileSync(trail.path, "utf8")).slice(waited.length);
  // It began outside a turn and ends while one is open.
  trail.sessionTurn = { n: 9 };
  child.stdin.end();
  await once(child, "exit");
  trail.sessionTurn = undefined;
  // `echo /bin/git` has white space in it, so it is not taken for `git`.
  spawnSync("echo /bin/git", { shell: true });
  execFileSync("echo /bin/git", { shell: true });
  execSync("echo /bin/git", { stdio: "pipe" });
  // It fails once, whatever else goes wrong with it later.
  const lost = spawn("no-such-program-bob-625", [], {
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const errors = [];
  lost.on("error", (error) => errors.push(error.code));
  await settle();
  lost.disconnect();
  await settle();
  const missing = spawnSync("no-such-program-bob-625");
  let thrownCode = null;
  try {
    spawnSync(5);
  } catch (err) {
    thrownCode = err?.code ?? null;
  }
  const missingCode = missing.error?.code ?? null;

  // No line: a copy from before the trail, and a start that throws.
  const copied = [
    copies[0](process.execPath, ["-e", "process.exit(4)"]).status,
    copies[1](process.execPath, ["-p", "5"], { encoding: "utf8" }).trim(),
    copies[2]("echo 6", { encoding: "utf8" }).trim(),
  ];
  const { code } = runSyncCatch(() => spawn(process.execPath, ["-e", "", "x".repeat(4e6)]));
  // No end: it runs on when this process is over.
  const lasting = spawn("sleep", ["2"], { stdio: "ignore", detached: true });
  await once(lasting, "spawn");
  lasting.unref();
  const codes = { missingCode, thrownCode, errors, code };
  console.log(JSON.stringify({ waited, running, copied, ...codes }));
}

async function scenarioN() {
  openTrail({ agent: "agent-a" });
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const psk = { ciphers: "PSK-AES128-GCM-SHA256", maxVersion: "TLSv1.2" };
  const server = https.createServer({ ...psk, pskCallback: () => key }, (_q, a) => a.end("hello"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const proxy = await startHttpServer(() => {});
  const tunnel = [];
  proxy.server.on("connect", (_req, near) => {
    const far = net.connect(port, "127.0.0.1", () => {
      near.write("HTTP/1.1 200 OK\r\n\r\n");
      near.pipe(far).pipe(near);
    });
    for (const end of [near, far]) end.on("error", () => {});
    tunnel.push(near, far);
  });
  const client = {
    ...psk,
    pskCallback: () => ({ psk: key, identity: "x" }),
    checkServerIdentity: () => undefined,
  };
  const ask = (options) =>
    new Promise((resolve, reject) => {
      const req = https.get({ host: "127.0.0.1", port, ...options }, async (res) => {
        const over = closed(req.socket);
        let text = "";
        for await (const piece of res) text += piece;
        await over;
        resolve(text);
      });
      req.on("error", reject);
    });
  try {
    const answers = [await ask({ ...client, agent: false })];
    const proxyEnv = { HTTPS_PROXY: `http://127.0.0.1:${proxy.port}` };
    answers.push(await ask({ ...client, agent: new https.Agent({ ...client, proxyEnv }) }));
    await settle();
    console.log(JSON.stringify({ port, proxy: proxy.port, answers }));
  } finally {
    for (const end of tunnel) end.destroy();
    server.closeIdleConnections();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await proxy.close();
  }
}

async function scenarioO() {
  openTrail({ agent: "agent-a" });
  const uncaught = [];
  const onUncaught = (err) => {
    uncaught.push(err?.code ?? err?.message ?? String(err));
  };
  process.on("uncaughtException", onUncaught);
  const serverSockets = new Set();
  const netServer = net.createServer((s) => {
    serverSockets.add(s);
    s.on("close", () => serverSockets.delete(s));
    s.resume();
  });
  await new Promise((resolve) => netServer.listen(0, "127.0.0.1", resolve));
  const { port: netPort } = netServer.address();
  try {
    const socket = net.connect(netPort, "127.0.0.1");
    socket.resume();
    await once(socket, "connect");
    Object.defineProperty(socket, "bytesRead", {
      get() {
        throw new Error("not for the program");
      },
    });
    socket.end();
    await once(socket, "close");

    const child = spawn(process.execPath, ["-e", ""]);
    Object.defineProperty(child, "spawnfile", {
      get() {
        throw new Error("not for the program");
      },
    });
    await once(child, "exit");

    const refusedPort = await unusedPort();
    await new Promise((resolve) => {
      process.once("uncaughtException", resolve);
      net.connect(refusedPort, "127.0.0.1");
    });
    await new Promise((resolve) => {
      process.once("uncaughtException", resolve);
      http.get({ host: "127.0.0.1", port: refusedPort, agent: false });
    });
    await settle();
    console.log(JSON.stringify({ netPort, refusedPort, uncaught }));
  } finally {
    process.off("uncaughtException", onUncaught);
    for (const s of serverSockets) s.destroy();
    await new Promise((resolve) => netServer.close(resolve));
  }
}

async function scenarioP() {
  openTrail({ agent: "agent-a" });
  let sawRequest = () => {};
  const pending = [];
  const { port, close } = await startHttpServer((_req, res) => {
    pending.push(res);
    sawRequest();
  });
  try {
    const rejected = [];
    const reasons = [[null], ["stop"], [Object.assign(new Error("x"), { code: 5 })], []];
    for (const args of reasons) {
      const seen = new Promise((resolve) => {
        sawRequest = resolve;
      });
      const controller = new AbortController();
      let didReject = false;
      const done = fetch(`http://127.0.0.1:${port}/wait`, {
        signal: controller.signal,
      }).catch(() => {
        didReject = true;
      });
      await seen;
      controller.abort(...args);
      await done;
      rejected.push(didReject);
      await settle();
    }
    // An error that fails when it is asked for its name still ends its request.
    const name = {
      get() {
        throw new Error("no name");
      },
    };
    const odd = Object.defineProperty(new Error("odd"), "name", name);
    const dispatcher = new Agent({ connect: (_to, done) => done(odd) });
    const failed = undiciRequest(`http://127.0.0.1:${port}/`, { dispatcher });
    rejected.push(await failed.catch((error) => error === odd));
    console.log(JSON.stringify({ port, rejected }));
  } finally {
    for (const res of pending) res.destroy();
    await close();
  }
}

async function scenarioQ() {
  trailFile = openTrail({ agent: "agent-a" }).path;
  let answer;
  const { port, close } = await startHttpServer((_req, res) => {
    res.writeProcessing(); // a 102, which is not the answer yet
    res.write("first part");
    answer = res;
  });
  const counts = [];
  const count = () => counts.push(reqLines());
  try {
    const fetched = await fetch(`http://127.0.0.1:${port}/`);
    count();
    answer.end();
    await fetched.text();
    await settle();
    count();
    const response = await new Promise((resolve) =>
      http.get(`http://127.0.0.1:${port}/`, { agent: false }, (res) => {
        count();
        resolve(res);
      }),
    );
    answer.end();
    response.resume();
    await once(response, "end");
    await settle();
    count();
    console.log(JSON.stringify({ port, counts }));
  } finally {
    await close();
  }
}

/** What has a connection's lines only, then what has none, then the same with a request's line. */
async function scenarioR() {
  openTrail({ agent: "agent-a" });
  const second = http2.createServer((_req, res) => res.end("second"));
  second.listen(0, "127.0.0.1");
  await once(second, "listening");
  const seen = [];
  const { server, port, close } = await startHttpServer((req, res) => {
    seen.push(req.url);
    res.end("ok");
  });
  const wss = new WebSocketServer({ server });
  const udp = createSocket("udp4");
  try {
    const session = http2.connect(`http://127.0.0.1:${second.address().port}`);
    const stream = session.request({ ":path": "/second" });
    stream.setEncoding("utf8");
    let text = "";
    for await (const piece of stream) text += piece;
    seen.push(text);
    session.close();
    await once(session, "close");

    const own = new globalThis.WebSocket(`ws://127.0.0.1:${port}/own`);
    await once(own, "open");
    seen.push("open");
    own.close();
    await once(own, "close");

    udp.bind(0, "127.0.0.1");
    await once(udp, "listening");
    const { port: udpPort } = udp.address();
    const sender = createSocket("udp4");
    sender.send("datagram", udpPort, "127.0.0.1");
    seen.push(String((await once(udp, "message"))[0]));
    sender.close();

    // Asks whether another program is there and may be signalled; this sends no signal.
    process.kill(process.ppid, 0);

    const resolver = new Resolver();
    resolver.setServers([`127.0.0.1:${udpPort}`]);
    const asked = resolver.resolve4("name.test").catch((error) => error.code);
    seen.push((await once(udp, "message"))[0].includes("name") ? "question" : "other");
    resolver.cancel();
    await asked;

    const url = `http://127.0.0.1:${port}/worker`;
    const code = `fetch(${JSON.stringify(url)}).then((answer) => answer.text());`;
    await once(new Worker(code, { eval: true }), "exit");

    const address = `http://127.0.0.1:${second.address().port}/second`;
    const dispatcher = new Agent({ useH2c: true });
    const answer = await undiciRequest(address, { dispatcher });
    seen.push(await answer.body.text());
    await dispatcher.close();
    server.removeAllListeners("upgrade");
    server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
    const refused = new globalThis.WebSocket(`ws://127.0.0.1:${port}/refused`);
    await once(refused, "error");
    seen.push("refused");
    await settle();
    console.log(JSON.stringify({ second: second.address().port, port, seen }));
  } finally {
    udp.close();
    wss.close();
    second.close();
    await close();
  }
}

/** Elapsed time, by a clock that only the scenario moves. */
async function scenarioS() {
  let now = 0;
  openTrail({ agent: "agent-a", mono: () => now });
  let answer;
  let arrived = () => {};
  const { port, close } = await startHttpServer((_req, res) => {
    answer = res;
    arrived();
  });
  try {
    now = 100;
    const sock = net.connect(port, "127.0.0.1");
    now = 103;
    await once(sock, "connect");
    now = 107;
    sock.destroy();
    await once(sock, "close");

    now = 200;
    const seen = new Promise((resolve) => {
      arrived = resolve;
    });
    const req = http.get(`http://127.0.0.1:${port}/`, { agent: false });
    now = 203;
    await seen;
    now = 211;
    answer.writeHead(200, { connection: "close" });
    answer.write("a");
    const [response] = await once(req, "response");
    now = 219;
    answer.end();
    response.resume();
    await once(req, "close");
    await settle();

    now = 300;
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
    now = 305;
    await once(child, "spawn");
    now = 323;
    child.stdin.end();
    await once(child, "exit");

    now = 400;
    const moving = {
      get cwd() {
        now = 429;
        return tmpdir();
      },
    };
    spawnSync(process.execPath, ["-e", ""], moving);

    now = 500;
    const asked = new Promise((resolve) => {
      arrived = resolve;
    });
    const fetched = fetch(`http://127.0.0.1:${port}/`);
    now = 505;
    await asked;
    now = 521;
    answer.end();
    await (await fetched).text();
    console.log(JSON.stringify({ port }));
  } finally {
    await close();
  }
}

/** A `Host` header with a name in it, on a connection to an address. */
async function scenarioT() {
  openTrail({ agent: "agent-a" });
  const marker = "header-marker.example";
  const headers = { host: marker };
  const hosts = [];
  const { port, close } = await startHttpServer((req, res) => {
    hosts.push(req.headers.host);
    res.end("ok");
  });
  const refused = await unusedPort();
  const dispatcher = new Agent();
  try {
    const answer = await undiciRequest(`http://127.0.0.1:${port}/`, { dispatcher, headers });
    await answer.body.dump();
    await undiciRequest(`http://127.0.0.1:${refused}/`, { dispatcher, headers }).catch(() => {});
    // The same when the program connects by code of its own, later.
    const connect = buildConnector({});
    const slow = new Agent({ connect: (to, done) => setTimeout(() => connect(to, done), 5) });
    const later = await undiciRequest(`http://127.0.0.1:${port}/`, { dispatcher: slow, headers });
    await later.body.dump();
    await slow.close();
    await new Promise((resolve) =>
      http.get({ host: "127.0.0.1", port, headers, agent: false }, (res) => {
        res.resume();
        res.on("close", resolve);
      }),
    );
    // A name that was asked for stays one, also when it leads to the address of the last one.
    await new Promise((resolve) =>
      http.get(`http://localhost:${port}/`, { agent: false }, (res) => {
        res.resume();
        res.on("close", resolve);
      }),
    );
    const named = await undiciRequest(`http://localhost:${port}/`, { dispatcher });
    await named.body.dump();
    await dispatcher.close();
    // Two addresses at once: the line has the one that was tried last.
    const answers = [1, 2].map((last) => ({ address: `127.0.0.${last}`, family: 4 }));
    for (const given of [answers, [{ address: "::1", family: 6 }, answers[0]]]) {
      const lookup = (_name, _options, done) => done(null, given);
      const both = net.connect({ host: marker, port, lookup });
      await once(both, "connect");
      both.destroy();
    }
    // Addresses that are not allowed: Node tells of an attempt with one, but not with two.
    const blockList = new net.BlockList();
    blockList.addRange("127.0.0.1", "127.0.0.2");
    for (const given of [[answers[0]], answers]) {
      const lookup = (_name, _options, done) => done(null, given);
      await closed(net.connect({ host: marker, port, lookup, blockList }).on("error", () => {}));
    }
    // The program looks at the address itself, in a listener that was there before.
    for (const late of [false, true]) {
      const denied = new net.Socket();
      denied.once("lookup", (_err, ip) => {
        if (blockList.check(ip))
          denied.destroy(Object.assign(new Error("refused"), { code: "EACCES" }));
      });
      denied.on("error", () => {});
      const over = closed(denied);
      const lookup = (_name, _options, done) => {
        const answer = () => done(null, [answers[0]]);
        if (late) setImmediate(answer);
        else answer();
      };
      denied.connect({ host: late ? "asked.example" : marker, port, lookup });
      await over;
    }
    // An answer that is no address.
    const wrong = (_name, _options, done) => done(null, [{ address: marker, family: 4 }]);
    const lost = net.connect({ host: marker, port, lookup: wrong });
    await closed(lost.on("error", () => {}));
    await settle();
    console.log(JSON.stringify({ port, refused, marker, hosts }));
  } finally {
    await close();
  }
}

/** One socket that is told to connect again, and one that is given up while it connects. */
async function scenarioU() {
  const trail = openTrail({ agent: "agent-a" });
  const { port, close } = await startHttpServer((_req, res) => res.end("ok"));
  const refused = [await unusedPort(), await unusedPort()];
  try {
    const socket = new net.Socket();
    socket.on("error", () => {});
    const attempt = async (n, to, then) =>
      await trail.runInTurn({ n }, async () => {
        const over = closed(socket);
        socket.connect(to, "127.0.0.1");
        if (then !== undefined) {
          await once(socket, "connect");
          then();
        }
        await over;
      });
    await attempt(3, refused[0]);
    await attempt(4, refused[1]);
    await attempt(5, port, () => socket.destroy());
    await attempt(6, port, () => socket.destroy(new Error("no code")));
    await attempt(7, refused[0]);

    // Told again before anybody has heard of the end.
    const hasty = net.connect(port, "127.0.0.1");
    await once(hasty, "connect");
    hasty.on("error", () => {});
    hasty.destroy(new Error("no code"));
    await new Promise((resolve) => hasty.connect(port, "127.0.0.1", resolve));
    hasty.destroy();
    await settle();

    const early = net.connect(port, "127.0.0.1");
    early.once("connectionAttempt", () => process.nextTick(() => early.destroy()));
    await once(early, "close");

    // The answer to a lookup that was given up comes late: before the socket has told of its end,
    // before the next attempt, or when that one stands.
    for (const when of [0, 1, 2]) {
      let answer;
      const again = new net.Socket();
      const lookup = (_name, _options, done) => {
        answer = () => done(null, "127.0.0.2", 4);
      };
      again.connect({ host: "first.test", port, lookup, autoSelectFamily: false });
      await Promise.resolve();
      again.destroy();
      if (when === 0) answer();
      await closed(again);
      if (when === 1) answer();
      await new Promise((resolve) => again.connect(port, "127.0.0.1", resolve));
      if (when === 2) answer();
      const over = closed(again);
      http.get({ createConnection: () => again, port }, (res) => res.resume());
      await over;
      await settle();
    }

    // Still open when the process ends.
    await once(net.connect(port, "127.0.0.1"), "connect");
    // No line: the process ends before Node has told that this one runs.
    process.stdout.write(JSON.stringify({ port, refused }), () => {
      spawn(process.execPath, ["-e", ""]);
      process.exit(0);
    });
    await settle(5_000);
  } finally {
    await close();
  }
}

/** Requests that end without an answer that Node announces. */
async function scenarioV() {
  const told = async (req) => {
    const events = [];
    const before = reqLines();
    let during;
    let after;
    req.once("close", () => {
      after = reqLines() - before;
    });
    for (const name of ["connect", "response", "abort", "error", "close"])
      req.on(name, (value) => {
        events.push(name === "error" ? `error ${value.code}` : name);
        if (name !== "connect") return;
        during = reqLines() - before;
        value.socket.destroy();
      });
    req.end();
    await Promise.race([closed(req), settle(1_000)]);
    await settle();
    if (during !== undefined) handedOver.push([during, after]);
    return events;
  };
  const { server, port, close } = await startHttpServer((_req, res) => res.end());
  let status = "200 OK";
  server.on("connect", (_req, socket) => socket.end(`HTTP/1.1 ${status}\r\n\r\n`));
  const run = async () => {
    status = "200 OK";
    const local = { host: "127.0.0.1", port, agent: false };
    const seen = [await told(http.request({ ...local, method: "CONNECT", path: "a.example:443" }))];
    const given = http.request(local);
    given.abort();
    seen.push(await told(given));
    status = "407 Proxy Authentication Required";
    const agent = new https.Agent({ proxyEnv: { HTTPS_PROXY: `http://127.0.0.1:${port}` } });
    seen.push(await told(https.request("https://b.example/", { agent })));
    agent.destroy();
    return seen;
  };
  try {
    const before = await run();
    trailFile = openTrail({ agent: "agent-a" }).path;
    const after = await run();
    console.log(JSON.stringify({ port, before, after, handedOver }));
  } finally {
    await close();
  }
}

/** The place of a request is the one that its connection reached, where bob knows that one. */
async function scenarioW() {
  const dir = mkdtempSync(join(tmpdir(), "bob-place-"));
  const socketPath = join(dir, "s.sock");
  const { port, close } = await startHttpServer((req, res) => {
    res.statusCode = req.url.startsWith("http:") ? 407 : 200;
    req.resume();
    res.end("ok");
  });
  const local = http.createServer((_req, res) => res.end("ok"));
  await new Promise((resolve) => local.listen(socketPath, resolve));
  const get = (...args) =>
    new Promise((resolve, reject) => {
      const req = http.get(...args, (res) => {
        res.resume();
        res.on("end", () => setImmediate(resolve));
      });
      req.on("error", reject);
    });
  const early = new http.Agent({ keepAlive: true });
  const proxied = new http.Agent({ proxyEnv: { HTTP_PROXY: `http://127.0.0.1:${port}` } });
  const dispatcher = new Agent({ connect: { socketPath } });
  try {
    await get(`http://127.0.0.1:${port}/`, { agent: early });
    openTrail({ agent: "agent-a" });
    await get(`http://127.0.0.1:${port}/`, { agent: early });
    await get("http://example.test:4567/", { agent: proxied });
    await get({ socketPath, path: "/", agent: false });
    const answer = await undiciRequest("http://name.test/", { dispatcher });
    await answer.body.dump();
    // It fails before its first piece.
    const nothing = {
      async *[Symbol.asyncIterator]() {
        await settle();
        yield Promise.reject(new Error("no upload"));
      },
    };
    const upload = { method: "POST", body: nothing };
    const error = await undiciRequest(`http://127.0.0.1:${port}/`, upload).catch((err) => err);
    await dispatcher.close();
    await settle();
    console.log(JSON.stringify({ port, socketPath, error: error.message }));
  } finally {
    early.destroy();
    proxied.destroy();
    await close();
    await new Promise((resolve) => local.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

const scenarios = {
  a: scenarioA,
  b: scenarioB,
  c: scenarioC,
  d: scenarioD,
  e: scenarioE,
  f: scenarioF,
  g: scenarioG,
  h: scenarioH,
  i: scenarioI,
  j: scenarioJ,
  k: scenarioK,
  l: scenarioL,
  m: scenarioM,
  n: scenarioN,
  o: scenarioO,
  p: scenarioP,
  q: scenarioQ,
  r: scenarioR,
  s: scenarioS,
  t: scenarioT,
  u: scenarioU,
  v: scenarioV,
  w: scenarioW,
};

const run = scenarios[process.argv[2]];
if (run === undefined) process.exit(2);
await run();
