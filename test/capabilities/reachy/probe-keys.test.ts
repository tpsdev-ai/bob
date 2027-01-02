import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { assertConfinementProbeKeys, MACH_SERVICES } from "./probe-keys.js";

const SOURCE = readFileSync(
  join(import.meta.dirname, "../../../sidecar/reachy-voice/egress-probe.py"),
  "utf8",
);

it.skipIf(process.platform !== "darwin")(
  "an error of the sandbox's check is not reported as a denial of the microphone",
  () => {
    const source = SOURCE.replace('b"device-microphone"', 'b"no such operation"');
    expect(source).not.toBe(SOURCE);
    const ran = spawnSync("python3", ["-I", "-c", source, '{"microphone": true}'], {
      encoding: "utf8",
    });
    expect(JSON.parse(ran.stdout)).toEqual({
      microphone: { ok: false, err: "RuntimeError: sandbox_check gave -1" },
    });
  },
);

it("P1/P3 probe key checks reject missing or extra results in either run", () => {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      SOURCE,
      JSON.stringify({
        tcp4: 9,
        tcp6: 9,
        udp4: 9,
        unixOther: "/nonexistent/reachy.sock",
        mdns: "/nonexistent/mdns.sock",
        mach: MACH_SERVICES,
        microphone: true,
        childTcp4: 9,
        exec: "/usr/bin/true",
        readOutside: "/nonexistent/read",
        writeOutside: "/nonexistent/write",
        unixStt: "/nonexistent/stt.sock",
        moveStt: "/nonexistent/stt.sock",
        removeStt: "/nonexistent/stt.sock",
        readModel: "/nonexistent/model",
      }),
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  const complete = JSON.parse(result.stdout);
  assertConfinementProbeKeys(complete, complete);
  for (const key of Object.keys(complete)) {
    const missing = { ...complete };
    delete missing[key];
    expect(() => assertConfinementProbeKeys(missing, complete)).toThrow();
    expect(() => assertConfinementProbeKeys(complete, missing)).toThrow();
  }
  const extra = { ...complete, unexpected: { ok: true, err: "" } };
  expect(() => assertConfinementProbeKeys(extra, complete)).toThrow();
  expect(() => assertConfinementProbeKeys(complete, extra)).toThrow();
});
