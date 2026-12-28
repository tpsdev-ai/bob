// bob#625 — every subject here runs under Node, because Bun does not send the
// channels observe.ts listens to; test/fixtures/trail/observe-subject.mjs is it.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const SUBJECT = join(import.meta.dir, "../../fixtures/trail/observe-subject.mjs");

type Line = { kind: string; fields: Record<string, unknown>; refs: Record<string, number> };

function run(scenario: string): { lines: Line[]; result: Record<string, unknown> } {
  const out = spawnSync("node", [SUBJECT, scenario], { encoding: "utf8", timeout: 90_000 });
  if (out.status !== 0) throw new Error(`${scenario} failed: ${out.stderr}`);
  const lines: Line[] = [];
  let result: Record<string, unknown> = {};
  for (const row of out.stdout.split("\n")) {
    if (row.startsWith("LINE ")) lines.push(JSON.parse(row.slice(5)) as Line);
    if (row.startsWith("RESULT ")) result = JSON.parse(row.slice(7)) as Record<string, unknown>;
  }
  return { lines, result };
}

test("one net line per request: fetch, undici, node:http, ws and pi's dispatcher", () => {
  const { lines, result } = run("channels");
  const nets = lines.filter((line) => line.kind === "net");
  expect(nets.length).toBe(7);
  expect(result.requests).toBe(4);
  expect(result.upgrades).toBe(3);
  expect(nets.map((line) => line.fields.st).sort()).toEqual([101, 101, 101, 200, 200, 200, 200]);
  const ends = lines.filter((line) => line.kind === "net.end");
  expect(ends.length).toBe(3);
  expect(ends[0].fields.ms).toBeNumber();
  expect(Object.keys(ends[0].fields).sort()).toEqual(["in", "ms", "out"]);
});

test("refused and unknown host carry the code and the host", () => {
  const { lines } = run("refused");
  expect(lines.length).toBe(2);
  expect(lines[0].fields).toMatchObject({ host: "127.0.0.1", err: "ECONNREFUSED" });
  expect(lines[1].fields).toMatchObject({ host: "no-such-host.invalid", err: "ENOTFOUND" });
});

test("a request that ends before a lookup has not-sent", () => {
  const { lines } = run("notsent");
  expect(lines.length).toBe(1);
  expect(lines[0].fields.host).toBe("not-sent");
});

test("a request given up by AbortSignal ends with ABORT_ERR", () => {
  const { lines } = run("abort");
  expect(lines.length).toBe(1);
  expect(lines[0].fields.err).toBe("ABORT_ERR");
});

test("two requests on one connection are two net lines", () => {
  const { lines, result } = run("twoconn");
  const nets = lines.filter((line) => line.kind === "net");
  expect(nets.length).toBe(2);
  expect(nets.every((line) => line.fields.st === 200)).toBe(true);
  expect(result.requests).toBe(2);
  expect(result.connections).toBe(1);
});

test("a unix socket line has neither host nor port", () => {
  const { lines } = run("unix");
  expect(lines.length).toBe(1);
  expect(lines[0].fields.via).toBe("unix");
  expect(lines[0].fields.host).toBeUndefined();
  expect(lines[0].fields.port).toBeUndefined();
  expect(lines[0].fields.st).toBe(200);
});

test("no marker from a path, query, header, user, body, argument, folder, program or error", () => {
  const { lines } = run("markers");
  expect(lines.filter((line) => line.kind === "net").length).toBe(3);
  expect(lines.filter((line) => line.kind === "proc").length).toBe(3);
  expect(JSON.stringify(lines)).not.toContain("zzmarkerzz");
});

test("context is read at the start, not at the end", () => {
  const { lines } = run("contexts");
  const net = lines.find((line) => line.kind === "net");
  expect(net?.refs).toEqual({ turn: 1, step: 1 });
  const proc = lines.find((line) => line.kind === "proc");
  expect(proc?.refs).toEqual({ turn: 3, step: 3 });
  const end = lines.find((line) => line.kind === "proc.end");
  expect(end?.refs).toEqual({ turn: 3, step: 3 });
});

test("spawnSync, execFileSync and execSync return exactly what they did before", () => {
  const { lines, result } = run("sync");
  expect(result.after).toEqual(result.before);
  const ends = lines.filter((line) => line.kind === "proc.end");
  expect(ends.some((line) => line.fields.rc === 1)).toBe(true);
  expect(ends.some((line) => line.fields.res === "cut-off")).toBe(true);
});

test("a throwing sink does not reach the request or the program", () => {
  const { result } = run("thrower");
  expect(result.status).toBe(200);
  expect(result.child).toBe(0);
  expect(Number(result.calls)).toBeGreaterThan(0);
});

test("250 requests before attach leave 200 lines and a gap count of 50", () => {
  const { lines } = run("queue");
  expect(lines.length).toBe(201);
  expect(lines[0]).toEqual({ kind: "gap-before", fields: { count: 50 }, refs: {} });
});
