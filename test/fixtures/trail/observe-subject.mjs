// The subject for test/shell/trail/observe.test.ts: it runs under Node, because
// Bun does not send the channels observe.ts listens to. Each scenario prints
// LINE records for what the observer handed over, then one RESULT object.

import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, fetch as undiciFetch, request as undiciRequest } from "undici";
import { WebSocket, WebSocketServer } from "ws";
import { observe } from "../../../dist/shell/trail/observe.js";
import { configureHttpDispatcher } from "../../../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";

const marker = "zzmarkerzz";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const scenario = process.argv[2] ?? "";
let turn;
let step;

function recorder() {
  const lines = [];
  const sink = {
    context: () => ({ turn, step }),
    record: (kind, fields, refs) => {
      lines.push({ kind, fields, refs });
      return lines.length;
    },
  };
  return { lines, sink };
}

function report(lines, result = {}) {
  for (const line of lines) console.log(`LINE ${JSON.stringify(line)}`);
  console.log(`RESULT ${JSON.stringify(result)}`);
}

const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const delay = req.url.includes("/slow") ? 300 : 0;
    setTimeout(() => res.end("ok"), delay);
  });
});
let requests = 0;
let connections = 0;
let upgrades = 0;
server.on("request", () => {
  requests += 1;
});
server.on("connection", () => {
  connections += 1;
});
const wss = new WebSocketServer({ noServer: true });
wss.on("connection", (ws) => ws.on("message", (data) => ws.send(data)));
server.on("upgrade", (req, socket, head) => {
  upgrades += 1;
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

async function main() {
  if (scenario === "channels") {
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await (await fetch(`${base}/fetch`)).text();
    const u = await undiciRequest(`${base}/undici`);
    await u.body.text();
    await new Promise((res, rej) => {
      const q = http.request({ host: "127.0.0.1", port, path: "/http" }, (r) => {
        r.resume();
        r.on("end", res);
      });
      q.on("error", rej);
      q.end();
    });
    await new Promise((res, rej) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      w.on("open", () => w.send("x"));
      w.on("message", () => w.close());
      w.on("close", res);
      w.on("error", rej);
    });
    await new Promise((res, rej) => {
      const w = new WebSocket(`ws://127.0.0.1:${port}/ws-package`);
      w.on("open", () => w.send("x"));
      w.on("message", () => w.close());
      w.on("close", res);
      w.on("error", rej);
    });
    await new Promise((res) => {
      const w = new globalThis.WebSocket(`ws://127.0.0.1:${port}/node-websocket`);
      w.onopen = () => w.send("x");
      w.onmessage = () => w.close();
      w.onclose = () => res();
      w.onerror = () => res();
    });
    configureHttpDispatcher(30_000);
    await (await fetch(`${base}/pi`)).text();
    await sleep(150);
    observer.stop();
    report(lines, { requests, upgrades, connections });
  } else if (scenario === "refused") {
    const closed = http.createServer();
    await new Promise((r) => closed.listen(0, "127.0.0.1", r));
    const deadPort = closed.address().port;
    await new Promise((r) => closed.close(r));
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await fetch(`http://127.0.0.1:${deadPort}/x`).catch(() => {});
    await fetch("http://no-such-host.invalid/x").catch(() => {});
    await sleep(150);
    observer.stop();
    report(lines, {});
  } else if (scenario === "abort") {
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await fetch(`${base}/slow`, { signal: AbortSignal.timeout(20) }).catch(() => {});
    await sleep(150);
    observer.stop();
    report(lines, {});
  } else if (scenario === "twoconn") {
    const agent = new Agent({ connections: 1, keepAliveTimeout: 5_000 });
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await (await undiciFetch(`${base}/one`, { dispatcher: agent })).text();
    await (await undiciFetch(`${base}/two`, { dispatcher: agent })).text();
    await sleep(100);
    observer.stop();
    await agent.close();
    report(lines, { requests, connections });
  } else if (scenario === "notsent") {
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    const ac = new AbortController();
    ac.abort();
    await new Promise((res) => {
      const q = http.request({ host: "127.0.0.1", port, path: "/early", signal: ac.signal });
      q.on("error", res);
      q.end();
    });
    await sleep(100);
    observer.stop();
    report(lines, {});
  } else if (scenario === "unix") {
    const sockPath = join(tmpdir(), `observe-${process.pid}.sock`);
    const unixServer = net.createServer((socket) => {
      socket.on("data", (data) => {
        if (data.includes("\r\n\r\n")) {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
        }
      });
    });
    await new Promise((r) => unixServer.listen(sockPath, r));
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await new Promise((res) => {
      const q = http.request({ socketPath: sockPath, path: "/unix" }, (r) => {
        r.resume();
        r.on("end", res);
      });
      q.on("error", res);
      q.end();
    });
    await sleep(100);
    observer.stop();
    unixServer.close();
    report(lines, {});
  } else if (scenario === "markers") {
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    await fetch(`${base}/${marker}?q=${marker}`, {
      method: "POST",
      headers: { "x-note": marker },
      body: marker,
    }).catch(() => {});
    await new Promise((res) => {
      const u = new URL(`${base}/user`);
      u.username = `user-${marker}`;
      u.password = "pw";
      const q = http.request(u, (r) => {
        r.resume();
        r.on("end", res);
      });
      q.on("error", res);
      q.end();
    });
    await fetch(`${base}/u`, { headers: { "x-note": marker } }).catch(() => {});
    spawn(`no-such-program-${marker}`, [`--${marker}`], { cwd: `/tmp/${marker}` }).on(
      "error",
      () => {},
    );
    spawn(`${marker}-prog`, [], { cwd: `/tmp/${marker}` }).on("error", () => {});
    spawnSync(`${marker}-prog`, [`--${marker}`]);
    await sleep(150);
    observer.stop();
    report(lines, {});
  } else if (scenario === "contexts") {
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    turn = 1;
    step = 1;
    const pending = fetch(`${base}/slow`).then((r) => r.text());
    await sleep(20);
    turn = 2;
    step = 2;
    await pending;
    turn = 3;
    step = 3;
    const child = new Promise((res) =>
      spawn("node", ["-e", "setTimeout(() => {}, 120)"]).on("close", res),
    );
    await sleep(30);
    turn = 4;
    step = 4;
    await child;
    await sleep(100);
    observer.stop();
    report(lines, {});
  } else if (scenario === "sync") {
    const run = () => {
      const out = {};
      const value = spawnSync("node", ["-e", "process.stdout.write('bytes')"], { encoding: null });
      out.spawn = {
        status: value.status,
        signal: value.signal,
        out: Buffer.from(value.stdout).toString("hex"),
      };
      const bad = spawnSync("node", ["-e", "process.exit(1)"]);
      out.exit = { status: bad.status, signal: bad.signal };
      const slow = spawnSync("node", ["-e", "setTimeout(() => {}, 500)"], { timeout: 50 });
      out.timeout = {
        status: slow.status,
        signal: slow.signal,
        code: slow.error?.code,
      };
      const missing = spawnSync("no-such-prog-xyz");
      out.missing = {
        status: missing.status,
        signal: missing.signal,
        code: missing.error?.code,
      };
      const file = execFileSync("node", ["-e", "process.stdout.write('bytes')"], {
        encoding: "buffer",
      });
      out.file = Buffer.from(file).toString("hex");
      const shell = execSync("node -e \"process.stdout.write('bytes')\"");
      out.shell = Buffer.from(shell).toString("hex");
      let thrown = null;
      try {
        execFileSync("no-such-prog-xyz");
      } catch (error) {
        thrown = { code: error.code, status: error.status, name: error.name };
      }
      out.thrown = thrown;
      return out;
    };
    const before = run();
    const { lines, sink } = recorder();
    const observer = observe();
    observer.attach(sink);
    const after = run();
    await sleep(50);
    observer.stop();
    report(lines, { before, after });
  } else if (scenario === "thrower") {
    let calls = 0;
    const observer = observe();
    observer.attach({
      context: () => ({}),
      record: () => {
        calls += 1;
        throw new Error("sink failure");
      },
    });
    const status = await fetch(`${base}/boom`).then((r) => r.status);
    const child = await new Promise((res) => {
      const c = spawn("node", ["-e", "process.exit(0)"]);
      c.on("close", (code) => res(code));
    });
    await sleep(50);
    observer.stop();
    report([], { status, child, calls });
  } else if (scenario === "queue") {
    const { lines, sink } = recorder();
    const observer = observe();
    for (let i = 0; i < 250; i += 1) {
      await new Promise((res, rej) => {
        const q = http.request({ host: "127.0.0.1", port, path: `/q${i}` }, (r) => {
          r.resume();
          r.on("end", res);
        });
        q.on("error", rej);
        q.end();
      });
    }
    observer.attach(sink);
    observer.stop();
    report(lines, {});
  } else {
    throw new Error(`unknown scenario ${scenario}`);
  }
}

try {
  await main();
} finally {
  wss.close();
  server.close();
  setTimeout(() => process.exit(0), 50);
}
