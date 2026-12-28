import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { createSocket } from "node:dgram";
import { channel } from "node:diagnostics_channel";
import { Resolver } from "node:dns/promises";
import { EventEmitter, once } from "node:events";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { request as undiciRequest } from "undici";
import { WebSocket, WebSocketServer } from "ws";

const { openTrail } = await import(process.env.TRAIL_MODULE);

async function startHttpServer(onRequest) {
  const server = http.createServer(onRequest);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    server,
    port,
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

  return { asyncResults, syncResults, execFileResults, execResults };
}

async function probe101(port) {
  return await new Promise((resolve) => {
    const events = [];
    let status = null;
    let code = null;
    const req = http.get(`http://127.0.0.1:${port}/upgrade`, { agent: false });
    req.on("response", (res) => {
      status = res.statusCode ?? null;
      events.push("response");
      res.resume();
    });
    req.on("error", (err) => {
      code = err?.code ?? null;
      events.push("error");
    });
    // Node ends the connection itself; with an `upgrade` listener it would leave it open.
    const late = setTimeout(() => {
      req.destroy();
      resolve({ events, status, code });
    }, 1_000);
    req.on("close", () => {
      clearTimeout(late);
      events.push("close");
      resolve({ events, status, code });
    });
  });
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
    counted.push({ m: "WS", st: 101 });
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
  const { port, close } = await startHttpServer((_req, res) => {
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
    });
  try {
    await trail.runInTurn({ n: 7 }, get);
    await trail.runInTurn({ n: 8 }, get);
    await get();
    agent.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ port }));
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
    const before101 = await probe101(port);
    openTrail({ agent: "agent-a" });
    const after101 = await probe101(port);
    const uncaughtCode = await new Promise((resolve) => {
      process.once("uncaughtException", (err) => resolve(err?.code ?? null));
      spawn("no-such-program-bob-625");
    });
    await new Promise((resolve) => setImmediate(resolve));
    console.log(JSON.stringify({ port, before101, after101, uncaughtCode }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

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
  for (const origin of ["https://one.example", "http://two.example", "http://[::1]:8080"]) {
    const request = { method: "GET", origin };
    tell("undici:request:create", { request });
    tell("undici:client:sendHeaders", { request });
    tell("undici:request:headers", { request, response: { statusCode: 200 } });
    tell("undici:request:trailers", { request });
    tell("undici:request:error", { request, error: new Error("too late") });
  }
  // A request from before the trail was opened has no line, and its answer still arrives.
  const early = new EventEmitter();
  let answered = false;
  early.on("upgrade", () => {
    answered = true;
  });
  tell("http.client.request.start", { request: early });
  early.emit("upgrade", { statusCode: 101 });
  // A message of another shape ends nothing.
  for (const name of ["undici:request:trailers", "net.client.socket", "child_process"])
    tell(name, {});
  await settle();
  console.log(JSON.stringify({ answered, port }));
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

    const turn = { n: 7 };
    const first = await trail.runInTurn(turn, startThree);
    // The steps keep the number that the turn had when they began.
    turn.n = 8;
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
  spawnSync("echo a", { shell: true });
  execFileSync("echo a", { shell: true });
  spawnSync("echo a", { shell: "/bin/bash" });
  const missing = spawnSync("no-such-program-bob-625");
  let thrownCode = null;
  try {
    spawnSync(5);
  } catch (err) {
    thrownCode = err?.code ?? null;
  }
  const missingCode = missing.error?.code ?? null;
  console.log(JSON.stringify({ waited, running, missingCode, thrownCode }));
}

async function scenarioN() {
  openTrail({ agent: "agent-a" });
  const key = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const psk = { ciphers: "PSK-AES128-GCM-SHA256", maxVersion: "TLSv1.2" };
  const server = https.createServer({ ...psk, pskCallback: () => key }, (_q, a) => a.end("hello"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    let sockClosed = Promise.resolve();
    const answer = await new Promise((resolve, reject) => {
      const req = https.get(
        {
          host: "127.0.0.1",
          port,
          agent: false,
          ...psk,
          pskCallback: () => ({ psk: key, identity: "x" }),
          checkServerIdentity: () => undefined,
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      const watchClose = (sock) => {
        sockClosed = new Promise((done) => {
          if (sock.closed) done();
          else sock.once("close", done);
        });
      };
      if (req.socket) watchClose(req.socket);
      else req.once("socket", watchClose);
      req.on("error", reject);
    });
    await sockClosed;
    await settle();
    console.log(JSON.stringify({ port, answer }));
  } finally {
    server.closeIdleConnections();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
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
    console.log(JSON.stringify({ port, rejected }));
  } finally {
    for (const res of pending) res.destroy();
    await close();
  }
}

async function scenarioQ() {
  const trail = openTrail({ agent: "agent-a" });
  let answer;
  const { port, close } = await startHttpServer((_req, res) => {
    res.writeProcessing(); // a 102, which is not the answer yet
    res.write("first part");
    answer = res;
  });
  const counts = [];
  const count = () => counts.push(readFileSync(trail.path, "utf8").split('"k":"req"').length - 1);
  try {
    const fetched = await fetch(`http://127.0.0.1:${port}/`);
    await settle();
    count();
    answer.end();
    await fetched.text();
    await settle();
    count();
    const [response] = await once(
      http.get(`http://127.0.0.1:${port}/`, { agent: false }),
      "response",
    );
    await settle();
    count();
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

/** What has a connection's lines only, and then what has none. */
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

    const resolver = new Resolver();
    resolver.setServers([`127.0.0.1:${udpPort}`]);
    const asked = resolver.resolve4("name.test").catch((error) => error.code);
    seen.push((await once(udp, "message"))[0].includes("name") ? "question" : "other");
    resolver.cancel();
    await asked;

    const url = `http://127.0.0.1:${port}/worker`;
    const code = `fetch(${JSON.stringify(url)}).then((answer) => answer.text());`;
    await once(new Worker(code, { eval: true }), "exit");
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log(JSON.stringify({ second: second.address().port, port, seen }));
  } finally {
    udp.close();
    wss.close();
    second.close();
    await close();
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
};

const run = scenarios[process.argv[2]];
if (run === undefined) process.exit(2);
await run();
