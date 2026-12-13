import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { BLESSED_CATALOG, lookupCapability } from "../../src/shell/capability-catalog.js";
import { capabilityConfigEnv, resolveCapabilities } from "../../src/shell/capability-loader.js";

describe("blessed catalog", () => {
  it("blesses the fixture capability as implemented", () => {
    const entry = lookupCapability("fixture");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("fixture");
  });

  it("blesses the discord capability as implemented (PR3)", () => {
    const entry = lookupCapability("discord");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("discord");
    expect(entry?.manifest.provides?.tools).toEqual([
      "discord_reply",
      "discord_react",
      "discord_fetch",
    ]);
    expect(entry?.manifest.provides?.serves).toBe(true);
  });

  it("blesses discord as a self-referencing specifier, not a path", () => {
    // The defect this replaces: discord was blessed as a path relative to the
    // shell package, which resolves only inside a checkout. A specifier into
    // this package's own `exports` map resolves in a checkout AND in a
    // published install, and to the same built file in both.
    const spec = lookupCapability("discord")?.manifest.piPackage ?? "";
    expect(spec).toBe("@tpsdev-ai/bob/capabilities/discord");
  });

  it("blesses EVERY implemented capability through the exports map", () => {
    // The invariant, as a check rather than as prose a reviewer has to recall:
    // no blessed capability may reintroduce a path or an npm:/git: source.
    for (const [name, entry] of Object.entries(BLESSED_CATALOG)) {
      if (entry.notYetImplemented) continue;
      expect(entry.manifest.piPackage, name).toBe(`@tpsdev-ai/bob/capabilities/${name}`);
    }
  });

  it("blesses the flair capability as implemented", () => {
    const entry = lookupCapability("flair");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("flair");
    expect(entry?.manifest.provides?.tools).toEqual([
      "flair_search",
      "flair_write",
      "flair_get",
      "flair_list",
    ]);
    expect(entry?.manifest.provides?.serves).toBe(false);
    expect(entry?.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/flair");
  });

  it("blesses the observatory capability as implemented (team-view producer)", () => {
    const entry = lookupCapability("observatory");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("observatory");
    expect(entry?.manifest.provides?.tools).toEqual(["observatory_report"]);
    expect(entry?.manifest.provides?.serves).toBe(false);
    expect(entry?.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/observatory");
  });

  it("blesses the presence capability as implemented (replaces the heartbeat placeholder)", () => {
    const entry = lookupCapability("presence");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("presence");
    // presence ships no tools — it is a runtime beacon + turn summary, not a
    // tool surface.
    expect(entry?.manifest.provides?.tools).toEqual([]);
    // It "serves" (a persistent beacon + turn-end capture), so it only wires
    // under BOB_PERSISTENT — exactly like discord's gateway.
    expect(entry?.manifest.provides?.serves).toBe(true);
    expect(entry?.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/presence");
  });

  it("the old heartbeat placeholder is GONE (replaced by presence)", () => {
    // presence IS the heartbeat — one liveness system. The separate placeholder
    // must not linger so an agent cannot declare a now-removed capability.
    expect(lookupCapability("heartbeat")).toBeUndefined();
    expect(BLESSED_CATALOG.heartbeat).toBeUndefined();
  });

  it("blesses the anchored-edit capability as implemented", () => {
    const entry = lookupCapability("anchored-edit");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("anchored-edit");
    expect(entry?.manifest.provides?.tools).toEqual([
      "read_lines",
      "edit_lines",
      "insert_after",
      "write_file",
    ]);
    expect(entry?.manifest.provides?.serves).toBe(false);
    expect(entry?.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/anchored-edit");
  });

  it("blesses the work capability (the managed run tool, bob#211) as implemented", () => {
    const entry = lookupCapability("work");
    expect(entry).toBeDefined();
    expect(entry?.notYetImplemented).toBeFalsy();
    expect(entry?.manifest.name).toBe("work");
    expect(entry?.manifest.provides?.tools).toEqual([
      "run",
      "run_status",
      "run_cancel",
      "apply_patch",
      "publish",
    ]);
    expect(entry?.manifest.provides?.serves).toBe(false);
    expect(entry?.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/work");
  });

  it("lists the still-planned capabilities as not-yet-implemented", () => {
    for (const name of ["mail"]) {
      const entry = lookupCapability(name);
      expect(entry, name).toBeDefined();
      expect(entry?.notYetImplemented, name).toBe(true);
    }
  });

  it("blesses the fixture the same way as a real capability", () => {
    // It used to be blessed as an absolute path into examples/, which meant the
    // capability the loader tests leaned on hardest was the one capability that
    // never exercised the resolution path being tested.
    expect(BLESSED_CATALOG.fixture.manifest.piPackage).toBe("@tpsdev-ai/bob/capabilities/fixture");
  });

  it("rejects a still-unbuilt capability through the loader", () => {
    const yaml = ["capabilities:", "  - mail", ""].join("\n");
    expect(() => resolveCapabilities({ yamlText: yaml })).toThrow(/not yet implemented/);
  });
});

// The load-bearing proof: the loader resolves the fixture, and a REAL pi
// AgentSession built with that extension source exposes the fixture's tool.
// This exercises the whole mechanism end-to-end (catalog → loader → pi
// resource loader → createAgentSession → tool surfaces) without an LLM call.
describe("capability mechanism — end to end with a real pi session", () => {
  it("composes the fixture capability's tool into the session", async () => {
    const yaml = ["capabilities:", "  - fixture", "", "fixture:", "  greeting: hi", ""].join("\n");
    const { extensionSources } = resolveCapabilities({ yamlText: yaml });
    expect(extensionSources).toHaveLength(1);

    const cwd = mkdtempSync(join(tmpdir(), "bob-cap-cwd-"));
    const agentDir = mkdtempSync(join(tmpdir(), "bob-cap-pi-"));
    try {
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        additionalExtensionPaths: extensionSources,
      });
      await loader.reload();

      // The extension loaded with no errors.
      const exts = loader.getExtensions();
      expect(exts.errors ?? []).toEqual([]);

      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
      });
      try {
        const toolNames = session.getAllTools().map((t) => t.name);
        expect(toolNames).toContain("bob_fixture_noop");
      } finally {
        session.dispose();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

// The same proof for a REAL capability rather than the fixture. flair is chosen
// because it opens nothing (no gateway, no network at load); discord and
// observatory take the identical path through the catalog.
describe("capability mechanism — a real capability, end to end", () => {
  it("resolves flair through the exports map and composes its tools", async () => {
    const yaml = [
      "capabilities:",
      "  - flair",
      "",
      "flair:",
      "  url: http://127.0.0.1:9",
      "  agentId: testbot",
      "  keyFile: /dev/null",
      "",
    ].join("\n");
    const resolution = resolveCapabilities({ yamlText: yaml });
    expect(resolution.extensionSources).toHaveLength(1);

    const source = resolution.extensionSources[0] ?? "";
    // Resolved, not blessed-as-written: an absolute path to the SHIPPED entry
    // point, which is what `exports` points at in a checkout and in an install.
    expect(source.startsWith("/")).toBe(true);
    expect(source.endsWith("/dist/capabilities/flair/index.js")).toBe(true);
    expect(existsSync(source)).toBe(true);

    const cwd = mkdtempSync(join(tmpdir(), "bob-cap-pkg-cwd-"));
    const agentDir = mkdtempSync(join(tmpdir(), "bob-cap-pkg-pi-"));
    const prevEnv = process.env.BOB_CAP_FLAIR;
    for (const [k, v] of Object.entries(capabilityConfigEnv(resolution))) process.env[k] = v;
    try {
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir,
        additionalExtensionPaths: resolution.extensionSources,
      });
      await loader.reload();
      expect(loader.getExtensions().errors ?? []).toEqual([]);

      const { session } = await createAgentSession({
        cwd,
        agentDir,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
      });
      try {
        const toolNames = session.getAllTools().map((t) => t.name);
        expect(toolNames).toContain("flair_search");
        expect(toolNames).toContain("flair_write");
        expect(toolNames).toContain("flair_get");
        expect(toolNames).toContain("flair_list");
      } finally {
        session.dispose();
      }
    } finally {
      if (prevEnv === undefined) delete process.env.BOB_CAP_FLAIR;
      else process.env.BOB_CAP_FLAIR = prevEnv;
      rmSync(cwd, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  }, 30000);
});
