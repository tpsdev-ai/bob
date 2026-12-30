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

// The scenarios are about what Node announces and about its child processes, so they run in
// Node, on this source built for it.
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
  // Node warns below a folder whose package.json names no type; any other warning is a failure.
  const quiet = "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON";
  const res = spawnSync("node", [quiet, subjectPath, scenario], {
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
      { k: "req", m: "GET", host: "127.0.0.1", port, st: 101 },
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
    // Depending on Node, the given-up request can still have a connection line, for its lookup.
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
    // The same bytes as the server has counted, and not the same number both ways.
    const [read, written] = (data.carried as number[][])[0];
    expect(read).not.toBe(written);
    expect([body[4].in, body[4].out]).toEqual([read, written]);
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

    // A getter is read once for each call; what a caller throws comes out, and no code of it runs.
    expect(data.after).toMatchObject({
      readResults: [1, 2].map(() => [0, true, true]),
      lookedAt: [3, expect.any(Number)],
      thrown: Array.from({ length: 6 }, () => [true, true, true]),
      looks: 0,
    });

    const all = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const body = all.slice(0, 31);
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
    // Two rounds that end well, then six in which the caller throws.
    const three = ["node", "node", "sh"];
    const ends = [1, 2].flatMap(() => three.map((prog) => ({ prog, end: { rc: 0, res: "ok" } })));
    const threw = Array.from({ length: 6 }, () =>
      three.map((prog) => ({ prog, end: { res: "failed" } })),
    );
    expect(stripLines(all.slice(31), true)).toEqual(
      [...ends, ...threw.flat()].flatMap(({ prog, end }) => [
        { k: "proc", prog },
        { k: "proc.end", prog, ...end },
      ]),
    );
  }, 25_000);

  it("h: leaves a 101 answer and an error that nobody handles to the program", () => {
    const { data, lines } = runSubject("h");
    expect(data.after101).toEqual(data.before101);
    expect((data.after101 as Array<{ open: boolean }>).map(({ open }) => open)).toEqual([
      false, // no handler of `upgrade`: Node ends the connection
      true,
      false, // taken away after the request had left
      true, // there only since then
    ]);
    expect(data.uncaughtCode).toBe("ENOENT");
    // The line comes when the request closes, not while the handler gets the connection.
    expect(data.handedOver).toEqual([0, 0, 1, 1].map((after) => [0, after]));
    const port = data.port as number;
    const reqs = lines.filter((l) => l.k === "req");
    expect(stripLines(reqs)).toEqual(
      [1, 2, 3, 4].map(() => ({ k: "req", m: "GET", host: "127.0.0.1", port, st: 101 })),
    );
    // Written while the connection is still open, where it stays open.
    const conns = lines.filter((l) => l.k === "conn");
    for (const at of [1, 3]) {
      const end = lines.find((l) => l.k === "conn.end" && l.step === conns[at].n);
      expect(Number(reqs[at].n)).toBeLessThan(Number(end?.n));
    }
    const failed = lines.filter((l) => l.k === "proc.end");
    expect(stripLines(failed)).toEqual([{ k: "proc.end", prog: "other", res: "failed" }]);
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

  it("k: writes no line twice after a second trail, and survives a message of another shape", () => {
    const { data, lines } = runSubject("k");
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", host: "127.0.0.1", port: data.port, err: "ECONNREFUSED" },
      ...[1, 3].flatMap((at) => [
        { k: "proc", prog: "node" },
        { k: "proc.end", step: body[at].n, prog: "node", rc: 0, res: "ok" },
      ]),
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

  it("m: has a program's line while it runs, with the name that the call gives", () => {
    const { data, lines } = runSubject("m");
    expect(data).toEqual({
      waited: ["start", "proc"],
      running: ["proc.end", "proc"],
      missingCode: "ENOENT",
      thrownCode: "ERR_INVALID_ARG_TYPE",
      errors: ["ENOENT", "ERR_IPC_DISCONNECTED"],
      copied: [4, "5", "6"],
      code: "E2BIG",
    });
    const all = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(all.slice(0, 4))).toEqual([
      { k: "proc", prog: "node" },
      { k: "proc.end", step: all[0].n, prog: "node", rc: 0, res: "ok" },
      { k: "proc", prog: "node" },
      { k: "proc.end", step: all[2].n, prog: "node", rc: 0, res: "ok" },
    ]);
    const body = all.slice(4);
    expect(stripLines(body)).toEqual([
      ...["other", "other", "sh"].flatMap((prog, index) => [
        { k: "proc", prog },
        { k: "proc.end", step: body[2 * index].n, prog, rc: 0, res: "ok" },
      ]),
      { k: "proc.end", prog: "other", res: "failed" },
      ...[7, 9].flatMap((at) => [
        { k: "proc", prog: "other" },
        { k: "proc.end", step: body[at].n, prog: "other", res: "failed" },
      ]),
      { k: "proc", prog: "other" }, // it outlives the process
    ]);
  }, 25_000);

  it("n: names the host of an encrypted request, and none for one inside a proxy's tunnel", () => {
    const { data, lines } = runSubject("n");
    expect(data.answers).toEqual(["hello", "hello"]);
    const { port, proxy } = data;
    const host = "127.0.0.1";
    expect(stripLines(lines.filter((l) => l.k === "req"))).toEqual([
      { k: "req", m: "GET", host, port, st: 200 },
      { k: "req", m: "GET", st: 200 },
    ]);
    // The last one is the proxy's own, in the same process.
    const conns = lines.filter((l) => l.k === "conn");
    expect(conns.map((l) => l.port)).toEqual([port, proxy, port]);
    const end = lines.find((l) => l.k === "conn.end" && l.step === conns[0].n);
    expect([Number(end?.in) > 0, Number(end?.out) > 0]).toEqual([true, true]);
  }, 25_000);

  it("o: isolates errors in trail listeners and preserves uncaught socket errors", () => {
    const { data, lines } = runSubject("o");
    expect(data.uncaught).toEqual(["ECONNREFUSED", "ECONNREFUSED"]);
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    expect(stripLines(body)).toEqual([
      { k: "conn", host: "127.0.0.1", port: data.netPort },
      { k: "conn", host: "127.0.0.1", port: data.refusedPort, err: "ECONNREFUSED" },
      { k: "conn", host: "127.0.0.1", port: data.refusedPort, err: "ECONNREFUSED" },
      { k: "req", m: "GET", err: "ECONNREFUSED" },
    ]);
  }, 25_000);

  it("p: records req error codes for odd abort reasons and normal AbortError", () => {
    const { data, lines } = runSubject("p");
    expect(data.rejected).toEqual([true, true, true, true, true]);
    const port = data.port as number;
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const req = { k: "req", m: "GET", host: "127.0.0.1", port };
    expect(stripLines(body.filter((l) => l.k === "req"))).toEqual([
      { ...req, err: "ABORT_ERR" },
      { ...req, err: "other" },
      { ...req, err: "other" },
      { ...req, err: "ABORT_ERR" },
      { k: "req", m: "GET", err: "other" },
    ]);
  }, 25_000);

  it("q: writes a request's line when its answer begins, and none when it ends", () => {
    const { data, lines } = runSubject("q");
    expect(data.counts).toEqual([1, 1, 2, 2]);
    expect(lines.filter((l) => l.k === "req").map((l) => l.st)).toEqual([200, 200]);
  }, 25_000);

  it("r: has no request for `node:http2` and a WebSocket of Node's own that opens, and nothing for UDP, a question to a name server and a worker", () => {
    const { data, lines } = runSubject("r");
    const seen = ["second", "open", "datagram", "question", "/worker", "second", "refused"];
    expect(data.seen).toEqual(seen);
    const { second, port } = data;
    const host = "127.0.0.1";
    // undici may connect once more after an answer that ended its connection.
    expect(stripLines(lines.slice(1, 11), true)).toEqual([
      { k: "conn", host, port: second },
      { k: "conn.end" },
      { k: "conn", host, port },
      { k: "conn.end" },
      // undici's HTTP/2, and a WebSocket that is refused
      { k: "conn", host, port: second },
      { k: "req", m: "GET", host, port: second, st: 200 },
      { k: "conn.end", err: "other" },
      { k: "conn", host, port },
      { k: "req", m: "GET", host, port, st: 403 },
      { k: "conn.end", err: "other" },
    ]);
    expect(lines.filter((l) => l.k === "req")).toHaveLength(2);
  }, 25_000);

  it("s: measures from the beginning of a connection or a program to its end, and of a request to its answer", () => {
    const { lines } = runSubject("s");
    expect(lines.filter((l) => l.ms !== undefined).map((l) => [l.k, l.ms])).toEqual([
      ["conn.end", 7],
      ["req", 11],
      ["conn.end", 19],
      ["proc.end", 23],
      ["proc.end", 29],
      ["req", 21],
    ]);
  }, 25_000);

  it("t: names the address that was asked for, not the name in a `Host` header", () => {
    const { data, lines, raw } = runSubject("t");
    const { port, refused, marker } = data;
    const named = `localhost:${port}`;
    expect(data.hosts).toEqual([marker, marker, marker, named, named]);
    expect(raw).not.toContain(String(marker));
    const host = "127.0.0.1";
    const body = lines.filter((l) => l.k === "conn" || l.k === "req");
    expect(stripLines(body)).toEqual([
      { k: "conn", host, port },
      { k: "req", m: "GET", host, port, st: 200 },
      { k: "conn", host, port: refused, err: "ECONNREFUSED" },
      { k: "req", m: "GET", err: "ECONNREFUSED" },
      ...[1, 2].flatMap(() => [
        { k: "conn", host, port },
        { k: "req", m: "GET", host, port, st: 200 },
      ]),
      ...[1, 2].flatMap(() => [
        { k: "conn", host: "localhost", port },
        { k: "req", m: "GET", host: "localhost", port, st: 200 },
      ]),
      { k: "conn", host, port },
      { k: "conn", host, port },
      { k: "conn", host, port, err: "other" },
      { k: "conn", host: "127.0.0.2", err: "other" },
      { k: "conn", host, err: "EACCES" },
      { k: "conn", host: "asked.example", err: "EACCES" },
      { k: "conn", host: "other", err: "other" },
    ]);
    const report = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(report.match(/failed \(other\)/g)).toHaveLength(3);
    expect(report.match(/failed \(EACCES\)/g)).toHaveLength(2);
  }, 25_000);

  it("u: has one line for each attempt of a socket that connects again, in its own turn", () => {
    const { data, lines } = runSubject("u");
    const port = data.port as number;
    const [one, two] = data.refused as number[];
    const host = "127.0.0.1";
    const body = lines.filter((l) => l.k !== "start" && l.k !== "stop");
    const stood = (at: number, turn: { turn?: number }, end = {}) => [
      { k: "conn", ...turn, host, port },
      { k: "conn.end", ...turn, step: body[at].n, ...end },
    ];
    expect(stripLines(body)).toEqual([
      { k: "conn", turn: 3, host, port: one, err: "ECONNREFUSED" },
      { k: "conn", turn: 4, host, port: two, err: "ECONNREFUSED" },
      ...stood(2, { turn: 5 }),
      ...stood(4, { turn: 6 }, { err: "other" }),
      { k: "conn", turn: 7, host, port: one, err: "ECONNREFUSED" },
      ...stood(7, {}),
      ...stood(9, {}),
      { k: "conn", host, port, err: "other" },
      ...[12, 15, 18].flatMap((at) => [
        { k: "conn", host, port },
        { k: "req", m: "GET", host, port, st: 200 },
        { k: "conn.end", step: body[at].n },
      ]),
      { k: "conn", host, port }, // still open when the process ended
    ]);
    const report = formatReport(auditTrail("agent-a", home)).join("\n");
    expect(report.match(/connection to \S+ failed \(other\)/g)).toHaveLength(1);
  }, 25_000);

  it("v: has the request that gives its connection over, the one given up at once and the one a proxy refused", () => {
    const { data, lines } = runSubject("v");
    expect(data.after).toEqual(data.before);
    expect(data.after).toEqual([
      ["connect", "close"],
      ["close", "abort"],
      ["error ERR_PROXY_TUNNEL", "close"],
    ]);
    expect(data.handedOver).toEqual([0, 1].map((after) => [0, after]));
    expect(stripLines(lines.filter((l) => l.k === "req"))).toEqual([
      { k: "req", m: "CONNECT", host: "127.0.0.1", port: data.port, st: 200 },
      { k: "req", m: "GET", err: "ABORT_ERR" },
      { k: "req", m: "GET", err: "other" },
    ]);
  }, 25_000);

  it("w: names the place that a request's connection had reached, and none when that is not known", () => {
    const { data, lines, raw } = runSubject("w");
    const { port, socketPath } = data;
    expect(data.error).toBe("no upload");
    for (const word of [socketPath, "example.test", "name.test"])
      expect(raw).not.toContain(String(word));
    const reqs = lines.filter((l) => l.k === "req");
    expect(stripLines(reqs)).toEqual([
      { k: "req", m: "GET", st: 200 }, // on a connection from before the trail
      { k: "req", m: "GET", host: "127.0.0.1", port, st: 407 }, // the proxy
      { k: "req", m: "GET", unix: true, st: 200 },
      { k: "req", m: "GET", unix: true, st: 200 },
      { k: "req", m: "POST", host: "127.0.0.1", port, err: "other" }, // nothing was uploaded
    ]);
    const report = formatReport(auditTrail("agent-a", home)).map((line) =>
      line.slice(20).replace(/ until .*/, ""),
    );
    expect(report.filter((line) => line.startsWith("request"))).toEqual([
      "request GET: unknown host 200",
      `request GET: 127.0.0.1:${port} 407`,
      "request GET: a local socket 200, 2 times",
      `request POST: 127.0.0.1:${port} other`,
    ]);
  }, 25_000);

  it("prints a turn's requests by host, local socket, error or none of them", () => {
    const r = new TrailRecorder({
      agent: "agent-a",
      home,
      now: () => new Date(Date.UTC(2026, 11, 27, 9, 0, 0)),
      mono: () => 0,
    });
    r.start({ ver: "1.0.0", pid: 999001 });
    const turn = r.record("turn", { org: "run" });
    r.runInTurn({ n: turn }, () => {
      r.record("req", { m: "GET", host: "a.example", port: 443, st: 200, ms: 1 });
      r.record("req", { m: "GET", unix: true, st: 200, ms: 1 });
      r.record("req", { m: "GET", err: "ENOTFOUND", ms: 1 });
      r.record("req", { m: "GET", st: 200, ms: 1 });
      r.record("conn", { unix: true, err: "ENOENT" });
    });
    r.record("turn.end", { org: "run", res: "ok" }, { turn });
    r.stop(0);

    const read = auditTrail("agent-a", home);
    expect(read.findings).toEqual([]);
    const report = formatReport(read);
    expect(report.join("\n")).not.toContain("undefined");
    expect(report.find((line) => line.includes("turn run:"))).toContain(
      "4 requests (a.example 1, local socket 1, ENOTFOUND 1, unknown host 1), 1 connections failed (local socket 1)",
    );
  });
});
