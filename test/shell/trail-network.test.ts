// bob#625: tests for network connections, HTTP requests and child processes in the trail.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { auditTrail, formatReport, type TrailLine } from "../../src/shell/trail/audit.js";
import { TrailRecorder } from "../../src/shell/trail/record.js";

const subjectPath = join(import.meta.dir, "../fixtures/trail/network-subject.mjs");
const ENVELOPE = new Set(["v", "agent", "boot", "n", "t", "mt", "h"]);
const MEASURED = new Set(["ms", "cpid", "in", "out"]);
const TIMED = new Set<unknown>(["conn.end", "req", "proc.end"]);

let home: string;
let built: string;

// Bun does not announce sockets, requests and programs, so the scenarios run in Node, on
// this source built for it.
beforeAll(async () => {
  built = mkdtempSync(join(tmpdir(), "bob-trail-build-"));
  const entry = join(import.meta.dir, "../../src/shell/trail/record.ts");
  const res = await Bun.build({ entrypoints: [entry], target: "node", outdir: built });
  expect(res.success).toBe(true);
});

afterAll(() => {
  rmSync(built, { recursive: true, force: true });
});

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "bob-trail-net-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

function runSubject(scenario: string): {
  data: Record<string, unknown>;
  lines: TrailLine[];
  raw: string;
} {
  const env = {
    ...process.env,
    HOME: home,
    BOB_STATE_DIR: join(home, ".bob"),
    TRAIL_MODULE: join(built, "record.js"),
  };
  delete env.BOB_TRAIL_PARENT;
  const res = spawnSync("node", [subjectPath, scenario], {
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
  const read = auditTrail("agent-a", home);
  expect(read.findings).toEqual([]);
  expect(read.files).toHaveLength(1);
  return {
    data: JSON.parse(res.stdout.trim()) as Record<string, unknown>,
    lines: read.files[0].lines,
    raw: readFileSync(read.files[0].path, "utf8"),
  };
}

function stripLines(lines: readonly TrailLine[], dropStep = false): TrailLine[] {
  return lines.map((line) => {
    const out: TrailLine = {};
    expect(line.ms !== undefined).toBe(TIMED.has(line.k));
    for (const [key, value] of Object.entries(line)) {
      if (ENVELOPE.has(key)) continue;
      if (MEASURED.has(key)) {
        expect(typeof value).toBe("number");
        expect(Number.isFinite(value)).toBe(true);
        continue;
      }
      if (dropStep && key === "step") continue;
      out[key] = value;
    }
    return out;
  });
}

describe("network, request and program observation", () => {
  it("a: records fetch, undici, node:http and ws WebSocket with conn.end bytes both ways", () => {
    const { data, lines } = runSubject("a");
    const port = data.port as number;
    const counted = data.counted as Array<{ m: string; st: number }>;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const conns = body.filter((l) => l.k === "conn");
    const connEnds = body.filter((l) => l.k === "conn.end");
    const reqs = body.filter((l) => l.k === "req");

    expect(stripLines(reqs)).toEqual([
      { k: "req", m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "req", m: "POST", host: "127.0.0.1", port, st: 201 },
      { k: "req", m: "DELETE", host: "127.0.0.1", port, st: 204 },
      { k: "req", m: "WS", host: "127.0.0.1", port, st: 101 },
    ]);
    expect(stripLines(reqs).map((r) => ({ m: r.m, st: r.st }))).toEqual(counted);
    expect(stripLines(conns)).toEqual(conns.map(() => ({ k: "conn", host: "127.0.0.1", port })));
    expect(connEnds.length).toBeGreaterThanOrEqual(1);
    expect(stripLines(connEnds, true)).toEqual(connEnds.map(() => ({ k: "conn.end" })));
    const connNumbers = new Set(conns.map((l) => l.n));
    for (const end of connEnds) {
      expect(connNumbers.has(end.step)).toBe(true);
      expect(end.in as number).toBeGreaterThan(0);
      expect(end.out as number).toBeGreaterThan(0);
    }
  }, 25_000);

  it("b: records refused port and unknown host with conn host/err and req without host", () => {
    const { data, lines } = runSubject("b");
    const port = data.port as number;
    const httpDns = data.httpDns as string;
    const fetchDns = data.fetchDns as string;
    expect(["ENOTFOUND", "EAI_AGAIN"]).toContain(httpDns);
    expect(["ENOTFOUND", "EAI_AGAIN"]).toContain(fetchDns);

    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", host: "127.0.0.1", port, err: "ECONNREFUSED" },
      { k: "req", m: "GET", err: "ECONNREFUSED" },
      { k: "conn", host: "no-such-host.invalid", err: httpDns },
      { k: "req", m: "GET", err: httpDns },
      { k: "conn", host: "127.0.0.1", port, err: "ECONNREFUSED" },
      { k: "req", m: "GET", err: "ECONNREFUSED" },
      { k: "conn", host: "no-such-host.invalid", err: fetchDns },
      { k: "req", m: "GET", err: fetchDns },
    ]);
  }, 25_000);

  it("c: names no host in a request line when nothing was reached or sent", () => {
    const { data, lines } = runSubject("c");
    const port = data.port as number;

    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body.filter((l) => l.k === "req"))).toEqual([
      { k: "req", m: "GET", err: "ABORT_ERR" },
      { k: "req", m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "req", m: "GET", host: "127.0.0.1", port, err: "ABORT_ERR" },
      { k: "req", m: "GET", host: "127.0.0.1", port, err: "ABORT_ERR" },
    ]);
    // Newer versions of Node look the name of the given-up request up all the same: that
    // lookup is a connection line.
    const [tried, reached] = [true, false].map((secret) =>
      stripLines(body.filter((l) => l.k === "conn" && (l.host !== "127.0.0.1") === secret)),
    );
    expect(tried.map((line) => line.host)).toEqual(tried.map(() => "secret-word.invalid"));
    // undici may connect once more after a request that was given up.
    expect(reached.length).toBeGreaterThanOrEqual(3);
    expect(reached).toEqual(reached.map(() => ({ k: "conn", host: "127.0.0.1", port })));
  }, 25_000);

  it("d: binds kept-alive conn to opening turn and each req to its own turn", () => {
    const { data, lines } = runSubject("d");
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", turn: 7, host: "127.0.0.1", port },
      { k: "req", turn: 7, m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "req", turn: 8, m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "req", m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "conn.end", turn: 7, step: body[0].n },
    ]);
  }, 25_000);

  it("e: records a unix socket with unix true and no host or port", () => {
    const { data, lines, raw } = runSubject("e");
    expect(raw).not.toContain(String(data.sockPath));
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", unix: true },
      { k: "conn.end", step: body[0].n },
    ]);
  }, 25_000);

  it("f: keeps marker words in path, query, header, URL user, body, arg, folder and prog out", () => {
    const { data, lines, raw } = runSubject("f");
    const port = data.port as number;
    const marker = data.marker as string;
    expect(raw).not.toContain(marker);

    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body.filter((l) => l.k === "req"))).toEqual([
      { k: "req", m: "POST", host: "127.0.0.1", port, st: 200 },
      { k: "req", m: "POST", host: "127.0.0.1", port, st: 200 },
    ]);
    const procs = body.filter((l) => l.k === "proc");
    const ends = body.filter((l) => l.k === "proc.end");
    expect(stripLines(procs)).toEqual([
      { k: "proc", prog: "other" },
      { k: "proc", prog: "other" },
    ]);
    expect(Object.hasOwn(procs[0], "cpid")).toBe(true);
    expect(Object.hasOwn(procs[1], "cpid")).toBe(false);
    expect(stripLines(ends)).toEqual([
      { k: "proc.end", step: procs[0].n, prog: "other", rc: 0, res: "ok" },
      { k: "proc.end", step: procs[1].n, prog: "other", rc: 0, res: "ok" },
    ]);
  }, 25_000);

  it("g: records spawn, spawnSync, execFileSync and execSync without changing results", () => {
    const { data, lines } = runSubject("g");
    expect(data.after).toEqual(data.before);

    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const procs = body.filter((l) => l.k === "proc");
    expect(procs).toHaveLength(15);
    for (const [index, proc] of procs.entries()) {
      expect(Object.hasOwn(proc, "cpid")).toBe(index < 3);
    }
    expect(stripLines(body, true)).toEqual([
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 0, res: "ok" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 3, res: "failed" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", res: "cut-off" },
      { k: "proc.end", prog: "other", res: "failed" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 0, res: "ok" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 3, res: "failed" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", res: "cut-off" },
      { k: "proc", prog: "other" },
      { k: "proc.end", prog: "other", res: "failed" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 0, res: "ok" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", rc: 3, res: "failed" },
      { k: "proc", prog: "node" },
      { k: "proc.end", prog: "node", res: "cut-off" },
      { k: "proc", prog: "other" },
      { k: "proc.end", prog: "other", res: "failed" },
      { k: "proc", prog: "sh" },
      { k: "proc.end", prog: "sh", rc: 0, res: "ok" },
      { k: "proc", prog: "sh" },
      { k: "proc.end", prog: "sh", rc: 3, res: "failed" },
      { k: "proc", prog: "sh" },
      { k: "proc.end", prog: "sh", res: "cut-off" },
      { k: "proc", prog: "sh" },
      { k: "proc.end", prog: "sh", rc: 127, res: "failed" },
    ]);
  }, 25_000);

  it("h: preserves uncaught ENOENT errors and 101 handling without an upgrade listener", () => {
    const { data, lines } = runSubject("h");
    expect(data.after101).toEqual(data.before101);
    expect(data.uncaughtCode).toBe("ENOENT");
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(body.some((l) => l.k === "proc.end" && l.prog === "other" && l.res === "failed")).toBe(
      true,
    );
  }, 25_000);

  it("i: tells how a request ended once, also a failed encryption and one that was given up", () => {
    const { data, lines } = runSubject("i");
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const req = { k: "req", m: "GET", host: "127.0.0.1", port };
    expect(stripLines(body.filter((l) => l.k === "req"))).toEqual([
      { ...req, err: "EPROTO" },
      { ...req, err: "other" },
      { ...req, st: 200 },
      { ...req, err: "ABORT_ERR" },
    ]);
    // undici may connect once more after a request that was given up.
    const conns = body.filter((l) => l.k === "conn").slice(0, 4);
    expect(stripLines(conns)).toEqual(
      [1, 2, 3, 4].map(() => ({ k: "conn", host: "127.0.0.1", port })),
    );
    const ends = body.filter((l) => l.k === "conn.end").slice(0, 4);
    expect(ends.map((l) => [l.step, l.err])).toEqual([
      [conns[0].n, "EPROTO"],
      [conns[1].n, "other"],
      [conns[2].n, "other"],
      [conns[3].n, "other"], // undici closes it with a code of its own
    ]);
  }, 25_000);

  it("j: names a refused place as it was asked for, and a program stopped by a signal", () => {
    const { data, lines } = runSubject("j");
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", unix: true, err: "ENOENT" },
      { k: "conn", host: "localhost", port: data.port, err: "ECONNREFUSED" },
      { k: "proc", prog: "node" },
      { k: "proc.end", step: body[2].n, prog: "node", res: "cut-off" },
    ]);
  }, 25_000);

  it("k: has one line for each step after a second trail, names the usual ports, survives another shape", () => {
    const { data, lines } = runSubject("k");
    expect(data.answered).toBe(true);
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", host: "127.0.0.1", port: data.port, err: "ECONNREFUSED" },
      { k: "req", m: "GET", host: "one.example", port: 443, st: 200 },
      { k: "req", m: "GET", host: "two.example", port: 80, st: 200 },
      { k: "req", m: "GET", host: "::1", port: 8080, st: 200 },
    ]);
  }, 25_000);

  it("l: binds steps to the number that the open turn had when they began, also when they end later", () => {
    const { data, lines } = runSubject("l");
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(body.some((l) => l.turn === 8 || l.turn === 10)).toBe(false);

    const conns = body.filter((l) => l.k === "conn");
    const connEnds = body.filter((l) => l.k === "conn.end");
    const reqs = body.filter((l) => l.k === "req");
    const procs = body.filter((l) => l.k === "proc");
    const procEnds = body.filter((l) => l.k === "proc.end");

    expect(stripLines(conns)).toEqual([
      { k: "conn", turn: 7, host: "127.0.0.1", port },
      { k: "conn", turn: 7, host: "127.0.0.1", port },
      { k: "conn", turn: 9, host: "127.0.0.1", port },
      { k: "conn", turn: 9, host: "127.0.0.1", port },
    ]);
    expect(stripLines(connEnds, true)).toEqual([
      { k: "conn.end", turn: 7, err: "other" },
      { k: "conn.end", turn: 7 },
      { k: "conn.end", turn: 9, err: "other" },
      { k: "conn.end", turn: 9 },
    ]);
    expect(new Set(connEnds.slice(0, 2).map((l) => l.step))).toEqual(
      new Set(conns.slice(0, 2).map((l) => l.n)),
    );
    expect(new Set(connEnds.slice(2, 4).map((l) => l.step))).toEqual(
      new Set(conns.slice(2, 4).map((l) => l.n)),
    );
    expect(stripLines(reqs)).toEqual([
      { k: "req", turn: 7, m: "GET", host: "127.0.0.1", port, st: 200 },
      { k: "req", turn: 9, m: "GET", host: "127.0.0.1", port, st: 200 },
    ]);
    expect(procs).toHaveLength(3);
    expect(stripLines(procs)).toEqual([
      { k: "proc", turn: 7, prog: "node" },
      { k: "proc", turn: 9, prog: "node" },
      { k: "proc", turn: 7, prog: "node" },
    ]);
    expect(stripLines(procEnds)).toEqual([
      { k: "proc.end", turn: 7, step: procs[0].n, prog: "node", rc: 0, res: "ok" },
      { k: "proc.end", turn: 9, step: procs[1].n, prog: "node", rc: 0, res: "ok" },
      { k: "proc.end", turn: 7, step: procs[2].n, prog: "node", rc: 0, res: "ok" },
    ]);
    expect(body).toHaveLength(16);
  }, 25_000);

  it("m: has a program's line while it runs, and names one in a shell as that shell", () => {
    const { data, lines } = runSubject("m");
    expect(data).toEqual({
      waited: ["start", "proc"],
      running: ["proc.end", "proc"],
      missingCode: "ENOENT",
      thrownCode: "ERR_INVALID_ARG_TYPE",
    });
    const all = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(all.slice(0, 4))).toEqual([
      { k: "proc", prog: "node" },
      { k: "proc.end", step: all[0].n, prog: "node", rc: 0, res: "ok" },
      { k: "proc", prog: "node" },
      { k: "proc.end", step: all[2].n, prog: "node", rc: 0, res: "ok" },
    ]);
    const body = all.slice(4);
    expect(body).toHaveLength(10);
    expect(stripLines(body)).toEqual([
      { k: "proc", prog: "sh" },
      { k: "proc.end", step: body[0].n, prog: "sh", rc: 0, res: "ok" },
      { k: "proc", prog: "sh" },
      { k: "proc.end", step: body[2].n, prog: "sh", rc: 0, res: "ok" },
      { k: "proc", prog: "bash" },
      { k: "proc.end", step: body[4].n, prog: "bash", rc: 0, res: "ok" },
      { k: "proc", prog: "other" },
      { k: "proc.end", step: body[6].n, prog: "other", res: "failed" },
      { k: "proc", prog: "other" },
      { k: "proc.end", step: body[8].n, prog: "other", res: "failed" },
    ]);
  }, 25_000);

  it("n: records an encrypted PSK request and conn.end with bytes both ways", () => {
    const { data, lines } = runSubject("n");
    expect(data.answer).toBe("hello");
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(body).toHaveLength(3);
    const conns = body.filter((l) => l.k === "conn");
    const reqs = body.filter((l) => l.k === "req");
    const connEnds = body.filter((l) => l.k === "conn.end");
    expect(stripLines(conns)).toEqual([{ k: "conn", host: "127.0.0.1", port }]);
    expect(stripLines(reqs)).toEqual([{ k: "req", m: "GET", host: "127.0.0.1", port, st: 200 }]);
    expect(stripLines(connEnds)).toEqual([{ k: "conn.end", step: conns[0].n }]);
    expect(connEnds[0].in as number).toBeGreaterThan(0);
    expect(connEnds[0].out as number).toBeGreaterThan(0);
  }, 25_000);

  it("o: isolates errors in trail listeners and preserves uncaught socket errors", () => {
    const { data, lines } = runSubject("o");
    expect(data.uncaught).toEqual(["ECONNREFUSED"]);
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", host: "127.0.0.1", port: data.netPort },
      { k: "conn", host: "127.0.0.1", port: data.refusedPort, err: "ECONNREFUSED" },
    ]);
  }, 25_000);

  it("p: records req error codes for odd abort reasons and normal AbortError", () => {
    const { data, lines } = runSubject("p");
    expect(data.rejected).toEqual([true, true, true, true]);
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const req = { k: "req", m: "GET", host: "127.0.0.1", port };
    expect(stripLines(body.filter((l) => l.k === "req"))).toEqual([
      { ...req, err: "ABORT_ERR" },
      { ...req, err: "other" },
      { ...req, err: "other" },
      { ...req, err: "ABORT_ERR" },
    ]);
  }, 25_000);

  it("q: writes a request's line when its answer begins, and none when it ends", () => {
    const { data, lines } = runSubject("q");
    expect(data.counts).toEqual([1, 1, 2, 2]);
    expect(lines.filter((l) => l.k === "req").map((l) => l.st)).toEqual([200, 200]);
  }, 25_000);

  it("r: has a connection only for HTTP/2 and Node's own WebSocket, and nothing for UDP, a question to a name server and a worker", () => {
    const { data, lines } = runSubject("r");
    expect(data.seen).toEqual(["second", "open", "datagram", "question", "/worker"]);
    expect(lines.map((l) => [l.k, l.port])).toEqual([
      ["start", undefined],
      ["conn", data.second],
      ["conn.end", undefined],
      ["conn", data.port],
      ["conn.end", undefined],
      ["stop", undefined],
    ]);
  }, 25_000);

  it("prints a request that reached no host, and a local socket", () => {
    const r = new TrailRecorder({
      agent: "agent-a",
      home,
      now: () => new Date(Date.UTC(2026, 11, 27, 9, 0, 0)),
      mono: () => 0,
    });
    r.start({ ver: "1.0.0", pid: 999001 });
    r.record("req", { m: "GET", ms: 1 });
    r.record("req", { m: "GET", err: "ENOTFOUND", ms: 1 });
    r.record("conn", { unix: true });
    const turn = r.record("turn", { org: "run" });
    r.runInTurn({ n: turn }, () => {
      r.record("req", { m: "GET", ms: 1 });
    });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.stop(0);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    const report = formatReport(read);
    expect(report.join("\n")).not.toContain("undefined");
    expect(report.find((line) => line.includes("turn run:"))).toContain(
      "1 requests (local socket 1)",
    );
  });
});
