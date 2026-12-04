// bob#356 V2b slice 1a: Developer ID signing for the voice launcher
// (build-voice-launcher.sh --identity/--keychain, --verify --identity).
//
// Every platform: the refusals the real script makes before any call that
// names a keychain, and the constants it shares with launch.py.
//
// macOS: the identity and certificate gates, through a copy of the script
// whose `security` and `codesign` calls go to a logging shim that answers
// from fixture files (no keychain exists in these cases); certificates from a
// local CA named like Apple's Developer ID CA; --verify --identity on a real
// ad-hoc build; and the requirement through the real csreq and codesign.
//
// macOS with BOB_SIGNING_PROOFS=1 (set by the CI job only): throwaway
// keychains under $RUNNER_TEMP, each holding self-signed or local-CA
// identities, used through the real `security`. After creation, each
// keychain file is checked with existsSync before later `security` calls that
// name it; cleanup calls `security delete-keychain` for each test keychain
// that exists.
// Signing with the real Apple-issued Developer ID identity is host-only
// (RUNBOOK step 5); the proof below signs with a self-signed identity.

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DARWIN = process.platform === "darwin";
const SIGNING_PROOFS = DARWIN && process.env.BOB_SIGNING_PROOFS === "1";
const DIR = realpathSync(join(import.meta.dirname, "../../../sidecar/reachy-voice"));
const BUILD = join(DIR, "build-voice-launcher.sh");
const LAUNCH = join(DIR, "launch.py");
const INPUTS = [
  BUILD,
  join(DIR, "voice-launcher.c"),
  join(DIR, "voice-launcher-Info.plist"),
  join(DIR, "voice-launcher.entitlements"),
  LAUNCH,
];
const IDENTIFIER = "dev.tps.reachy-voice.launcher";
const TEAM = "ABCDE12345";
const OTHER_TEAM = "ZZZZZ99999";
const LEAF = "0123456789abcdef0123456789abcdef01234567";
/** The search list the security shim reports. */
const LISTED = "/fixture/Library/Keychains/login.keychain-db";
const OPENSSL = "/usr/bin/openssl";
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rv-signing-")));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const refusal = (code: string) => `build-voice-launcher: ${code}\n`;

/** launch.py's expected_requirement(leaf, team). */
function expectedRequirement(leaf: string, team: string): string {
  const result = spawnSync(
    "python3",
    [
      "-I",
      "-c",
      `
import importlib.util,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
print(launch.expected_requirement(sys.argv[2], sys.argv[3]))
`,
      LAUNCH,
      leaf,
      team,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.replace(/\n$/, "");
}

let copies = 0;
/**
 * A copy of the build inputs (launch.py included) in its own directory, with
 * TEAM_ID set to `team` when given and, when `shim` is set, every `security`
 * and `codesign` call sent to a shim that logs it to `calls.log`. The shim
 * answers find-identity from `all.txt` (or `valid.txt` for -v) and
 * find-certificate from `certificates.pem` and list-keychains from
 * `search.txt`, and runs `on-<verb>` first when that file exists. The
 * codesign shim writes a signing call's (`-f -s`) arguments, one per line,
 * to `codesign.args`; it then fails every codesign call, or, with
 * `shim: "complete"`, signs ad hoc in place of the identity, reports the
 * Developer ID fields of `team` for `-d --verbose=4`, exits 0 for `-v -R`
 * and runs the real codesign for the rest. With `details` instead, only codesign is
 * shimmed: `-d --verbose=4` answers `details` on stderr, `-v -R` writes its
 * arguments to `requirement.args` and exits 0 when `satisfied` (else the
 * real codesign runs it), and every other call runs the real codesign.
 */
function copyInputs(
  how: { team?: string; shim?: boolean | "complete"; details?: string; satisfied?: boolean } = {},
) {
  const dir = join(scratch, `copy-${copies++}`);
  mkdirSync(dir);
  for (const file of INPUTS) copyFileSync(file, join(dir, file.slice(DIR.length + 1)));
  const script = join(dir, "build-voice-launcher.sh");
  if (how.team !== undefined) {
    const launch = join(dir, "launch.py");
    const text = readFileSync(launch, "utf8");
    expect(text.split('\nTEAM_ID = ""\n').length - 1).toBe(1);
    writeFileSync(launch, text.replace('\nTEAM_ID = ""\n', `\nTEAM_ID = "${how.team}"\n`));
  }
  if (how.shim) {
    const security = join(dir, "security-shim");
    writeFileSync(
      security,
      `#!/bin/sh
printf 'security %s\\n' "$*" >> '${dir}/calls.log'
if [ -f '${dir}/on-'"$1" ]; then
	/bin/sh '${dir}/on-'"$1" "$@" || exit $?
fi
case $1 in
list-keychains)
	case " $* " in
	*" -s "*) ;;
	*) /bin/cat '${dir}/search.txt' ;;
	esac ;;
find-identity)
	case " $* " in
	*" -v "*) /bin/cat '${dir}/valid.txt' ;;
	*) /bin/cat '${dir}/all.txt' ;;
	esac ;;
find-certificate) /bin/cat '${dir}/certificates.pem' ;;
set-keychain-settings | lock-keychain) ;;
*) exit 1 ;;
esac
`,
    );
    writeFileSync(join(dir, "search.txt"), `    "${LISTED}"\n`);
    const codesign = join(dir, "codesign-shim");
    // "complete": the signing call signs ad hoc instead, -d --verbose=4
    // reports the Developer ID fields of TEAM_ID, and -v -R exits 0 (an
    // Apple-anchored signature is host-only); the rest is the real codesign.
    const complete = `case "$1 $2" in
"-f -s")
	for last in "$@"; do :; done
	exec /usr/bin/codesign -f -s - -o runtime -i ${IDENTIFIER} --entitlements '${dir}/voice-launcher.entitlements' "$last" 2>/dev/null ;;
"-d --verbose=4")
	/usr/bin/codesign "$@" 2>&1 | /usr/bin/sed -e 's/flags=0x10002(adhoc,runtime)/flags=0x10000(runtime)/' \\
		-e 's/^Signature=adhoc$/Authority=Developer ID Application: Example Person (${how.team})/' \\
		-e 's/^TeamIdentifier=not set$/TeamIdentifier=${how.team}/' >&2
	exit 0 ;;
"-v -R") exit 0 ;;
esac
exec /usr/bin/codesign "$@"
`;
    writeFileSync(
      codesign,
      `#!/bin/sh
printf 'codesign %s %s\\n' "$1" "$2" >> '${dir}/calls.log'
case "$1 $2" in
"-f -s") printf '%s\\n' "$@" > '${dir}/codesign.args' ;;
esac
${how.shim === "complete" ? complete : "exit 1\n"}`,
    );
    chmodSync(security, 0o755);
    chmodSync(codesign, 0o755);
    const text = readFileSync(script, "utf8");
    expect(text.split("/usr/bin/security ").length - 1).toBe(8);
    expect(text.split("/usr/bin/codesign ").length - 1).toBe(6);
    writeFileSync(
      script,
      text
        .replaceAll("/usr/bin/security ", `${security} `)
        .replaceAll("/usr/bin/codesign ", `${codesign} `),
    );
  }
  if (how.details !== undefined) {
    writeFileSync(join(dir, "details.txt"), how.details);
    if (how.satisfied) writeFileSync(join(dir, "satisfied"), "");
    const codesign = join(dir, "codesign-details-shim");
    writeFileSync(
      codesign,
      `#!/bin/sh
case "$1 $2" in
"-d --verbose=4") /bin/cat '${dir}/details.txt' >&2; exit 0 ;;
"-v -R")
	printf '%s\\n' "$@" > '${dir}/requirement.args'
	[ ! -f '${dir}/satisfied' ] || exit 0 ;;
esac
exec /usr/bin/codesign "$@"
`,
    );
    chmodSync(codesign, 0o755);
    const text = readFileSync(script, "utf8");
    expect(text.split("/usr/bin/codesign ").length - 1).toBe(6);
    writeFileSync(script, text.replaceAll("/usr/bin/codesign ", `${codesign} `));
  }
  const run = (args: string[]) => {
    const result = spawnSync("/bin/sh", [script, ...args], { encoding: "utf8", cwd: dir });
    let calls: string[] = [];
    try {
      calls = readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n");
    } catch {
      // No call was logged.
    }
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls };
  };
  return { dir, script, run };
}

// ─── Every platform: the real script's refusals before any keychain call ────

describe("bob#356 V2b 1a — Developer ID arguments, refused before any keychain call", () => {
  const out = () => join(scratch, `never-${copies++}`, "voice-launcher");

  it.each([
    ["empty", ""],
    ["39 hex digits", LEAF.slice(1)],
    ["41 hex digits", `${LEAF}0`],
    ["a non-hex digit", `g${LEAF.slice(1)}`],
    ["a space", ` ${LEAF.slice(1)}`],
    ["a newline", `${LEAF.slice(1)}\n`],
  ])("refuses an --identity with %s (BUILD_IDENTITY_FORMAT), building and verifying", (_n, id) => {
    const target = out();
    for (const args of [
      ["--identity", id, "--keychain", "/nonexistent/a.keychain-db", target],
      ["--verify", "--identity", id, BUILD],
    ]) {
      const result = spawnSync("/bin/sh", [BUILD, ...args], { encoding: "utf8" });
      expect(result.stderr).toBe(refusal("BUILD_IDENTITY_FORMAT"));
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
    }
    expect(existsSync(target)).toBe(false);
  });

  it("refuses --identity without --keychain and --keychain without --identity (BUILD_IDENTITY_KEYCHAIN_PAIR)", () => {
    const target = out();
    for (const args of [
      ["--identity", LEAF, target],
      ["--keychain", "/nonexistent/a.keychain-db", target],
    ]) {
      const result = spawnSync("/bin/sh", [BUILD, ...args], { encoding: "utf8" });
      expect(result.stderr).toBe(refusal("BUILD_IDENTITY_KEYCHAIN_PAIR"));
      expect(result.status).toBe(1);
    }
    expect(existsSync(target)).toBe(false);
  });

  it("refuses a relative --keychain (BUILD_KEYCHAIN_NOT_ABSOLUTE)", () => {
    const result = spawnSync(
      "/bin/sh",
      [BUILD, "--identity", LEAF, "--keychain", "a.keychain-db", out()],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe(refusal("BUILD_KEYCHAIN_NOT_ABSOLUTE"));
    expect(result.status).toBe(1);
  });

  it("refuses a keychain file that does not exist, with no security or codesign call, then the real script does too (BUILD_KEYCHAIN_MISSING)", () => {
    const missing = join(scratch, "absent", "voice.keychain-db");
    const copy = copyInputs({ team: TEAM, shim: true });
    const shimmed = copy.run(["--identity", LEAF, "--keychain", missing, join(copy.dir, "out")]);
    expect(shimmed.stderr).toBe(refusal("BUILD_KEYCHAIN_MISSING"));
    expect(shimmed.calls).toEqual([]);
    // Only after the copy made no call: the real script, its real security.
    const target = out();
    const result = spawnSync(
      "/bin/sh",
      [BUILD, "--identity", LEAF, "--keychain", missing, target],
      { encoding: "utf8" },
    );
    expect(result.stderr).toBe(refusal("BUILD_KEYCHAIN_MISSING"));
    expect(result.status).toBe(1);
    expect(existsSync(target)).toBe(false);
  });

  it.each([
    ["the shipped empty one", ""],
    ["ten characters with lowercase letters", "abcde12345"],
    ["ten characters with a quote", 'ABCDE1234"'],
  ])(
    "refuses Developer ID while launch.py's Team ID is %s, with no security or codesign call (BUILD_TEAM_UNSET)",
    (_name, team) => {
      expect(team === "" || team.length === 10).toBe(true);
      const copy = copyInputs({ team, shim: true });
      const keychain = join(copy.dir, "present.keychain-db");
      writeFileSync(keychain, "");
      const built = copy.run(["--identity", LEAF, "--keychain", keychain, join(copy.dir, "out")]);
      expect(built.stderr).toBe(refusal("BUILD_TEAM_UNSET"));
      expect(built.status).toBe(1);
      const verified = copy.run(["--verify", "--identity", LEAF, copy.script]);
      expect(verified.stderr).toBe(refusal("BUILD_TEAM_UNSET"));
      expect(built.calls).toEqual([]);
      expect(verified.calls).toEqual([]);
      expect(existsSync(join(copy.dir, "out"))).toBe(false);
    },
  );

  it("launch.py pins TEAM_ID empty and the build script's identifier", () => {
    const launch = readFileSync(LAUNCH, "utf8");
    expect(launch.match(/^TEAM_ID = .*$/gm)).toEqual(['TEAM_ID = ""']);
    expect(/^LAUNCHER_IDENTIFIER = "([^"]+)"$/m.exec(launch)?.[1]).toBe(IDENTIFIER);
    expect(/^IDENTIFIER=(\S+)$/m.exec(readFileSync(BUILD, "utf8"))?.[1]).toBe(IDENTIFIER);
  });
});

// ─── Certificates (macOS openssl) ───────────────────────────────────────────

type Certificate = {
  name: string;
  pem: string;
  key: string;
  sha1: string;
  subject: string;
  /** Its NotAfter as YYYY-MM-DDTHH:MM:SSZ (certificates a local CA issues). */
  notAfter?: string;
};

function openssl(args: string[], cwd: string) {
  const result = spawnSync(OPENSSL, args, { cwd, encoding: "utf8", timeout: 60_000 });
  expect(result.status, `openssl ${args.join(" ")}: ${result.stderr}`).toBe(0);
}

function sha1(pem: string): string {
  const der = Buffer.from(pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""), "base64");
  return createHash("sha1").update(der).digest("hex");
}

const LEAF_EXTENSIONS = `
[leaf]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
[client]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,clientAuth
`;

/** YYYYMMDDHHMMSSZ, `days` from now. */
function stamp(days: number): string {
  return `${new Date(Date.now() + days * 86_400_000).toISOString().replace(/[-:T]|\.\d+/g, "")}`;
}

/** A local CA named like Apple's Developer ID G2 CA unless `name` says otherwise, and leaves it issues. */
function localCA(dir: string, name = { cn: "Developer ID Certification Authority", ou: "G2" }) {
  mkdirSync(join(dir, "db"), { recursive: true });
  writeFileSync(join(dir, "db", "index.txt"), "");
  writeFileSync(join(dir, "db", "serial"), "01\n");
  writeFileSync(
    join(dir, "ca.cnf"),
    `[req]
distinguished_name = dn
prompt = no
[dn]
CN = ${name.cn}
OU = ${name.ou}
O = Apple Inc.
C = US
[ca_ext]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
[ca]
default_ca = local
[local]
dir = ${join(dir, "db")}
database = $dir/index.txt
serial = $dir/serial
new_certs_dir = $dir
default_md = sha256
policy = any
unique_subject = no
copy_extensions = none
[any]
commonName = supplied
organizationalUnitName = optional
organizationName = optional
countryName = optional
${LEAF_EXTENSIONS}`,
  );
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      "ca.key",
      "-out",
      "ca.pem",
      "-days",
      "30",
      "-config",
      "ca.cnf",
      "-extensions",
      "ca_ext",
    ],
    dir,
  );
  const issue = (
    name: string,
    subject: { cn: string; ou: string; secondCN?: string },
    how: { from?: number; to?: number; extensions?: string } = {},
  ): Certificate => {
    const names = subject.secondCN
      ? `0.CN = ${subject.cn}\n1.CN = ${subject.secondCN}`
      : `CN = ${subject.cn}`;
    writeFileSync(
      join(dir, `${name}.cnf`),
      `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\n${names}\nOU = ${subject.ou}\nO = Example Person\nC = US\n`,
    );
    const end = stamp(how.to ?? 30);
    openssl(
      [
        "req",
        "-new",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        `${name}.key`,
        "-out",
        `${name}.csr`,
        "-config",
        `${name}.cnf`,
      ],
      dir,
    );
    openssl(
      [
        "ca",
        "-batch",
        "-config",
        "ca.cnf",
        "-cert",
        "ca.pem",
        "-keyfile",
        "ca.key",
        "-in",
        `${name}.csr`,
        "-out",
        `${name}.pem`,
        "-startdate",
        stamp(how.from ?? -1),
        "-enddate",
        end,
        "-extensions",
        how.extensions ?? "leaf",
        "-notext",
      ],
      dir,
    );
    const pem = readFileSync(join(dir, `${name}.pem`), "utf8");
    const notAfter = end.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
    return {
      name,
      pem,
      key: join(dir, `${name}.key`),
      sha1: sha1(pem),
      subject: subject.cn,
      notAfter,
    };
  };
  return { ca: readFileSync(join(dir, "ca.pem"), "utf8"), issue };
}

/** A self-signed code-signing certificate. */
function selfSigned(dir: string, name: string, subject: { cn: string; ou: string }): Certificate {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${name}.cnf`),
    `[req]\ndistinguished_name = dn\nprompt = no\n[dn]\nCN = ${subject.cn}\nOU = ${subject.ou}\nO = Example Person\nC = US\n${LEAF_EXTENSIONS}`,
  );
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      `${name}.key`,
      "-out",
      `${name}.pem`,
      "-days",
      "2",
      "-config",
      `${name}.cnf`,
      "-extensions",
      "leaf",
    ],
    dir,
  );
  const pem = readFileSync(join(dir, `${name}.pem`), "utf8");
  return { name, pem, key: join(dir, `${name}.key`), sha1: sha1(pem), subject: subject.cn };
}

const DEVELOPER_ID = { cn: `Developer ID Application: Example Person (${TEAM})`, ou: TEAM };

/** find-identity's listing, without -v (both sections) or with it (valid ones only). */
function listing(all: Certificate[], valid: Certificate[]) {
  const lines = (list: Certificate[]) =>
    list.map((c, i) => `  ${i + 1}) ${c.sha1.toUpperCase()} "${c.subject}"`).join("\n");
  return {
    all: `Policy: Code Signing\n  Matching identities\n${lines(all)}\n     ${all.length} identities found\n\n  Valid identities only\n${lines(valid)}\n     ${valid.length} valid identities found\n`,
    valid: `${lines(valid)}\n     ${valid.length} valid identities found\n`,
  };
}

// ─── macOS: the identity and certificate gates, through the shim ────────────

describe.skipIf(!DARWIN)("bob#356 V2b 1a — the Developer ID gates (shim, no keychain)", () => {
  let authority: ReturnType<typeof localCA>;
  let good: Certificate;
  beforeAll(() => {
    authority = localCA(join(scratch, "ca"));
    good = authority.issue("good", DEVELOPER_ID);
  });

  /**
   * A shimmed Developer ID build with `identity` (default: the good leaf)
   * listed as the keychain's identities, find-certificate answering `held`
   * (default: the identity and the CA) and the -v listing `valid` (default:
   * the identity).
   */
  function shimBuild(
    identity: Certificate,
    how: {
      all?: Certificate[];
      valid?: Certificate[];
      held?: string;
      on?: Record<string, string>;
      plist?: (text: string) => string;
      search?: string;
      complete?: true;
    } = {},
  ) {
    const copy = copyInputs({ team: TEAM, shim: how.complete ? "complete" : true });
    const keychain = join(copy.dir, "voice.keychain-db");
    writeFileSync(keychain, "");
    if (how.search !== undefined) {
      writeFileSync(join(copy.dir, "search.txt"), how.search.replaceAll("KEYCHAIN", keychain));
    }
    if (how.plist) {
      const info = join(copy.dir, "voice-launcher-Info.plist");
      writeFileSync(info, how.plist(readFileSync(info, "utf8")));
    }
    const lists = listing(how.all ?? [identity], how.valid ?? [identity]);
    writeFileSync(join(copy.dir, "all.txt"), lists.all);
    writeFileSync(join(copy.dir, "valid.txt"), lists.valid);
    writeFileSync(join(copy.dir, "certificates.pem"), how.held ?? `${identity.pem}${authority.ca}`);
    for (const [verb, body] of Object.entries(how.on ?? {})) {
      writeFileSync(
        join(copy.dir, `on-${verb}`),
        body.replaceAll("KEYCHAIN", keychain).replaceAll("DIR", copy.dir),
      );
    }
    const target = join(copy.dir, "out");
    const result = copy.run(["--identity", identity.sha1, "--keychain", keychain, target]);
    if (!how.complete) {
      expect(existsSync(target)).toBe(false);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
    }
    return { ...result, keychain, dir: copy.dir, target };
  }

  const head = (keychain: string) => [
    `security set-keychain-settings -lu -t 300 ${keychain}`,
    "security list-keychains -d user",
    `security list-keychains -d user -s ${keychain} ${LISTED}`,
    `security find-identity -p codesigning ${keychain}`,
    `security find-certificate -a -p ${keychain}`,
  ];
  const valid = (keychain: string) => `security find-identity -v -p codesigning ${keychain}`;
  /** The exit's calls: setting the saved search list, then lock-keychain. */
  const tail = (keychain: string) => [
    `security list-keychains -d user -s ${LISTED}`,
    `security lock-keychain ${keychain}`,
  ];

  it("reaches codesign only with the identity, keychain, runtime, no timestamp and the requirement launch.py builds, and calls lock-keychain on exit", () => {
    const run = shimBuild(good);
    // The shim fails the signing call itself.
    expect(run.stderr).toBe(refusal("BUILD_SIGNATURE_INVALID"));
    expect(run.calls).toEqual([
      ...head(run.keychain),
      valid(run.keychain),
      "codesign -f -s",
      ...tail(run.keychain),
    ]);
    const args = readFileSync(join(run.dir, "codesign.args"), "utf8").split("\n").slice(0, -1);
    expect(args.slice(0, -1)).toEqual([
      "-f",
      "-s",
      good.sha1,
      "--keychain",
      run.keychain,
      "-o",
      "runtime",
      "--timestamp=none",
      "-i",
      IDENTIFIER,
      "--entitlements",
      join(run.dir, "voice-launcher.entitlements"),
      `-r=designated => ${expectedRequirement(good.sha1, TEAM)}`,
    ]);
    expect(args.at(-1)).toMatch(/\/voice-launcher$/);
  }, 60_000);

  it("takes the identity's SHA-1 in either case", () => {
    const upper = { ...good, sha1: good.sha1.toUpperCase() };
    const run = shimBuild(upper, { all: [good], valid: [good] });
    expect(run.stderr).toBe(refusal("BUILD_SIGNATURE_INVALID"));
    expect(readFileSync(join(run.dir, "codesign.args"), "utf8").split("\n")[2]).toBe(good.sha1);
  }, 60_000);

  it.each([
    ["two identities", (other: Certificate) => ({ all: [good, other] })],
    ["another identity only", (other: Certificate) => ({ all: [other] })],
    ["no identity", (_other: Certificate) => ({ all: [] })],
  ])("refuses a keychain listing %s (BUILD_IDENTITY_NOT_UNIQUE)", (_name, how) => {
    const other = authority.issue(`other-${copies}`, DEVELOPER_ID);
    const run = shimBuild(good, how(other));
    expect(run.stderr).toBe(refusal("BUILD_IDENTITY_NOT_UNIQUE"));
    expect(run.calls).toEqual([...head(run.keychain).slice(0, 4), ...tail(run.keychain)]);
  });

  it.each([
    ["is named other than Developer ID Application", "wrong-cn"],
    ["is self-signed", "self-signed"],
    ["names an issuer outside G2", "g1-issuer"],
    ["names an issuer other than Developer ID Certification Authority", "other-issuer"],
    ["lacks the codeSigning extended key usage", "client-auth"],
    ["is not among the certificates the keychain holds, another Developer ID one is", "not-held"],
    ["has a second CN after its Developer ID Application one", "two-cn"],
  ])(
    "refuses a certificate that %s (BUILD_NOT_DEVELOPER_ID)",
    (_name, kind) => {
      let identity = good;
      let held: string | undefined;
      if (kind === "wrong-cn") {
        identity = authority.issue("wrong-cn", {
          cn: `Apple Development: Example (${TEAM})`,
          ou: TEAM,
        });
      } else if (kind === "self-signed") {
        identity = selfSigned(join(scratch, "self"), "self", DEVELOPER_ID);
      } else if (kind === "g1-issuer") {
        identity = localCA(join(scratch, "g1"), {
          cn: "Developer ID Certification Authority",
          ou: "Apple Certification Authority",
        }).issue("g1", DEVELOPER_ID);
      } else if (kind === "other-issuer") {
        identity = localCA(join(scratch, "other-issuer"), {
          cn: "Example Certification Authority",
          ou: "G2",
        }).issue("other-issuer", DEVELOPER_ID);
      } else if (kind === "two-cn") {
        identity = authority.issue("two-cn", { ...DEVELOPER_ID, secondCN: "Example Second Name" });
      } else if (kind === "client-auth") {
        identity = authority.issue("client-auth", DEVELOPER_ID, { extensions: "client" });
      } else {
        held = `${authority.issue("held", DEVELOPER_ID).pem}${authority.ca}`;
      }
      const run = shimBuild(identity, { held });
      expect(run.stderr).toBe(refusal("BUILD_NOT_DEVELOPER_ID"));
      expect(run.calls).toEqual([...head(run.keychain), ...tail(run.keychain)]);
    },
    60_000,
  );

  it("refuses a plist with another identifier in Developer ID mode before any security call", () => {
    const run = shimBuild(good, {
      plist: (text) =>
        text.replace(`<string>${IDENTIFIER}</string>`, "<string>example.other</string>"),
    });
    expect(run.stderr).toBe(refusal("BUILD_IDENTIFIER_MISMATCH"));
    expect(run.calls).toEqual([]);
  });

  it("refuses a certificate whose subject OU is another Team ID (BUILD_TEAM_MISMATCH)", () => {
    const other = authority.issue("other-team", {
      cn: `Developer ID Application: Example Person (${TEAM})`,
      ou: OTHER_TEAM,
    });
    const run = shimBuild(other);
    expect(run.stderr).toBe(refusal("BUILD_TEAM_MISMATCH"));
    expect(run.calls).toEqual([...head(run.keychain), ...tail(run.keychain)]);
  });

  it.each([
    ["expired", -3, -2],
    ["not yet valid", 2, 3],
  ])("refuses a certificate that is %s (BUILD_CERTIFICATE_NOT_CURRENT)", (name, from, to) => {
    const run = shimBuild(authority.issue(name.replaceAll(" ", "-"), DEVELOPER_ID, { from, to }));
    expect(run.stderr).toBe(refusal("BUILD_CERTIFICATE_NOT_CURRENT"));
    expect(run.calls).toEqual([...head(run.keychain), ...tail(run.keychain)]);
  });

  it("refuses an identity the valid-only listing does not name (BUILD_IDENTITY_INVALID)", () => {
    const run = shimBuild(good, { valid: [] });
    expect(run.stderr).toBe(refusal("BUILD_IDENTITY_INVALID"));
    expect(run.calls).toEqual([...head(run.keychain), valid(run.keychain), ...tail(run.keychain)]);
  });

  // The keychain file disappears during one call: the next call that would
  // name it is never made (macOS security would use the login keychain), and
  // the exit does not lock it; after a list change was attempted, these cases
  // assert a `list-keychains -s` call with the saved list.
  it.each([
    ["set-keychain-settings", "set-keychain-settings", 2, false],
    ["reading the search list", "list-keychains", 2, false],
    [
      "setting the search list",
      "list-keychains",
      3,
      true,
      `case " $* " in *" -s "*) /bin/rm -f 'KEYCHAIN' ;; esac\n`,
    ],
    ["find-identity", "find-identity", 4, true],
    ["find-certificate", "find-certificate", 5, true],
  ])(
    "stops when the keychain is gone after %s (BUILD_KEYCHAIN_MISSING)",
    (_name, verb, made, restored, hook = "/bin/rm -f 'KEYCHAIN'\n") => {
      const run = shimBuild(good, { on: { [verb as string]: hook as string } });
      expect(run.stderr).toBe(refusal("BUILD_KEYCHAIN_MISSING"));
      expect(run.calls).toEqual([
        ...head(run.keychain).slice(0, made as number),
        ...(restored ? tail(run.keychain).slice(0, 1) : []),
      ]);
    },
  );

  it("stops before its first security call when the keychain is gone after the plist checks (BUILD_KEYCHAIN_MISSING)", () => {
    const copy = copyInputs({ team: TEAM, shim: true });
    const keychain = join(copy.dir, "voice.keychain-db");
    writeFileSync(keychain, "");
    // The last step before the keychain is first used: remove the file there.
    const at = '\nnamed=$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$INFO"';
    const text = readFileSync(copy.script, "utf8");
    expect(text.split(at).length - 1).toBe(1);
    writeFileSync(copy.script, text.replace(at, `\n/bin/rm -f '${keychain}'${at}`));
    const target = join(copy.dir, "out");
    const run = copy.run(["--identity", good.sha1, "--keychain", keychain, target]);
    expect(run.stderr).toBe(refusal("BUILD_KEYCHAIN_MISSING"));
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    expect(existsSync(target)).toBe(false);
    expect(run.calls).toEqual([]);
  });

  it("stops before codesign when the keychain is gone after the valid-only listing (BUILD_KEYCHAIN_MISSING)", () => {
    // The -v listing is the second find-identity: remove the file on that one.
    const run = shimBuild(good, {
      on: {
        "find-identity": `case " $* " in *" -v "*) /bin/rm -f 'KEYCHAIN' ;; esac\n`,
      },
    });
    expect(run.stderr).toBe(refusal("BUILD_KEYCHAIN_MISSING"));
    expect(run.calls).toEqual([
      ...head(run.keychain),
      valid(run.keychain),
      ...tail(run.keychain).slice(0, 1),
    ]);
  }, 60_000);

  it("refuses a keychain whose lock settings cannot be set, and still calls lock-keychain on exit (BUILD_KEYCHAIN_SETTINGS)", () => {
    const run = shimBuild(good, { on: { "set-keychain-settings": "exit 1\n" } });
    expect(run.stderr).toBe(refusal("BUILD_KEYCHAIN_SETTINGS"));
    expect(run.calls).toEqual([head(run.keychain)[0], tail(run.keychain)[1]]);
  });

  it("warns when the keychain cannot be locked on exit (BUILD_KEYCHAIN_NOT_LOCKED)", () => {
    const run = shimBuild(good, { on: { "lock-keychain": "exit 1\n" } });
    expect(run.stderr).toBe(
      `${refusal("BUILD_SIGNATURE_INVALID")}build-voice-launcher: BUILD_KEYCHAIN_NOT_LOCKED\n`,
    );
    expect(run.calls.at(-1)).toBe(tail(run.keychain)[1]);
  }, 60_000);

  it("puts the keychain first on the search list for the build and calls list-keychains to set the saved list on exit, paths with spaces included", () => {
    const spaced = "/fixture/Shared Keychains/a b.keychain-db";
    const run = shimBuild(good, {
      search: `    "${spaced}"\n    "${LISTED}"\n`,
      on: {
        "list-keychains": `case " $* " in *" -s "*) printf '%s\\n' "$@" >> 'DIR/list-args'; printf -- '--\\n' >> 'DIR/list-args' ;; esac\n`,
      },
    });
    expect(run.stderr).toBe(refusal("BUILD_SIGNATURE_INVALID"));
    const sets = readFileSync(join(run.dir, "list-args"), "utf8").split("--\n").slice(0, -1);
    expect(sets).toEqual([
      `list-keychains\n-d\nuser\n-s\n${run.keychain}\n${spaced}\n${LISTED}\n`,
      `list-keychains\n-d\nuser\n-s\n${spaced}\n${LISTED}\n`,
    ]);
  }, 60_000);

  it("leaves a search list that already holds the keychain as it is", () => {
    const run = shimBuild(good, { search: `    "${LISTED}"\n    "KEYCHAIN"\n` });
    expect(run.stderr).toBe(refusal("BUILD_SIGNATURE_INVALID"));
    expect(run.calls).toEqual([
      ...head(run.keychain).slice(0, 2),
      ...head(run.keychain).slice(3),
      valid(run.keychain),
      "codesign -f -s",
      tail(run.keychain)[1],
    ]);
  }, 60_000);

  it.each([
    [
      "cannot be read",
      { on: { "list-keychains": `case " $* " in *" -s "*) ;; *) exit 1 ;; esac\n` } },
      false,
    ],
    [
      "holds a line that is not a quoted path",
      { search: `    "${LISTED}"\n    unquoted\n` },
      false,
    ],
    [
      "cannot be set",
      { on: { "list-keychains": `case " $* " in *" -s "*) exit 1 ;; esac\n` } },
      true,
    ],
  ])("refuses a search list that %s (BUILD_SEARCH_LIST)", (_name, how, set) => {
    const run = shimBuild(good, how as { on?: Record<string, string>; search?: string });
    expect(run.stderr).toBe(
      set
        ? `${refusal("BUILD_SEARCH_LIST")}build-voice-launcher: BUILD_SEARCH_LIST_NOT_RESTORED\n`
        : refusal("BUILD_SEARCH_LIST"),
    );
    expect(run.calls).toEqual(
      set
        ? [...head(run.keychain).slice(0, 3), ...tail(run.keychain)]
        : [...head(run.keychain).slice(0, 2), tail(run.keychain)[1]],
    );
  });

  it("warns when the search list cannot be set back on exit (BUILD_SEARCH_LIST_NOT_RESTORED)", () => {
    const run = shimBuild(good, {
      on: { "list-keychains": `[ "$4" != "-s" ] || [ "$5" = 'KEYCHAIN' ] || exit 1\n` },
    });
    expect(run.stderr).toBe(
      `${refusal("BUILD_SIGNATURE_INVALID")}build-voice-launcher: BUILD_SEARCH_LIST_NOT_RESTORED\n`,
    );
    expect(run.calls.slice(-2)).toEqual(tail(run.keychain));
  }, 60_000);

  it("completes a Developer ID build: exits 0 and prints the seven lines, and RUNBOOK step 5's record of them reads back", () => {
    const run = shimBuild(good, { complete: true });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    const cdhash = /^CDHash=([0-9a-f]{40})$/m.exec(
      spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", run.target], { encoding: "utf8" })
        .stderr,
    )?.[1];
    const sha256 = createHash("sha256").update(readFileSync(run.target)).digest("hex");
    expect(good.notAfter).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(run.stdout).toBe(
      [
        `identifier=${IDENTIFIER}`,
        `cdhash=${cdhash}`,
        `sha256=${sha256}`,
        `teamid=${TEAM}`,
        `requirement=${expectedRequirement(good.sha1, TEAM)}`,
        `leaf=${good.sha1}`,
        `notafter=${good.notAfter}`,
        "",
      ].join("\n"),
    );
    expect(run.calls.slice(-2)).toEqual(tail(run.keychain));
    // RUNBOOK step 5's record pipeline, as written there, on this output.
    const runbook = readFileSync(join(DIR, "RUNBOOK.md"), "utf8");
    const pipeline = /^(\{ printf 'mode=developer-id\\n'; .*?; \}) \|$/m.exec(runbook)?.[1];
    expect(pipeline).toBeDefined();
    const record = spawnSync("/bin/sh", ["-c", pipeline as string], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", BUILD_OUT: run.stdout.replace(/\n$/, "") },
    });
    expect(record.status, record.stderr).toBe(0);
    const recordFile = join(run.dir, "voice-launcher.record");
    writeFileSync(recordFile, record.stdout);
    const read = spawnSync(
      "python3",
      [
        "-I",
        "-c",
        `
import importlib.util,json,sys
spec = importlib.util.spec_from_file_location("launch", sys.argv[1])
launch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launch)
launch.LAUNCHER_RECORD = sys.argv[2]
print(json.dumps(launch.read_launcher_record()))
`,
        LAUNCH,
        recordFile,
      ],
      { encoding: "utf8" },
    );
    expect(read.status, read.stderr).toBe(0);
    expect(JSON.parse(read.stdout)).toEqual({
      mode: "developer-id",
      sha256,
      leaf: good.sha1,
      notafter: good.notAfter,
    });
  }, 60_000);
});

// ─── macOS: --verify --identity on a real ad-hoc build ──────────────────────

describe.skipIf(!DARWIN)("bob#356 V2b 1a — --verify in Developer ID mode", () => {
  it("refuses an ad-hoc build (BUILD_NOT_DEVELOPER_ID)", () => {
    const built = join(scratch, "adhoc", "voice-launcher");
    mkdirSync(join(scratch, "adhoc"));
    const build = spawnSync(BUILD, [built], { encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    const copy = copyInputs({ team: TEAM });
    const result = copy.run(["--verify", "--identity", LEAF, built]);
    expect(result.stderr).toBe(refusal("BUILD_NOT_DEVELOPER_ID"));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    const adhoc = copy.run(["--verify", built]);
    expect(adhoc.status, adhoc.stderr).toBe(0);
  }, 60_000);
});

// ─── macOS: the requirement through the real csreq and codesign ─────────────

describe.skipIf(!DARWIN)(
  "bob#356 V2b 1a — the designated requirement, real csreq and codesign",
  () => {
    it("compiles the requirement the build signs with, in the -r=designated form", () => {
      const requirement = expectedRequirement(LEAF, TEAM);
      const compiled = spawnSync("/usr/bin/csreq", [`-r=designated => ${requirement}`, "-t"], {
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(compiled.status, compiled.stderr).toBe(0);
      expect(compiled.stdout).toContain(`identifier "${IDENTIFIER}" and anchor apple generic`);
      expect(compiled.stdout).toContain(`certificate leaf[subject.OU] = ${TEAM}`);
      expect(compiled.stdout).toContain(`certificate leaf = H"${LEAF}"`);
    });

    it("codesign -v -R: an Apple-signed binary satisfies a requirement naming its leaf certificate's SHA-1, and fails one naming another", () => {
      const dir = join(scratch, "apple-signed");
      mkdirSync(dir);
      const extracted = spawnSync(
        "/usr/bin/codesign",
        ["-d", `--extract-certificates=${join(dir, "certificate")}`, "/bin/ls"],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(extracted.status, extracted.stderr).toBe(0);
      const leaf = createHash("sha1")
        .update(readFileSync(join(dir, "certificate0")))
        .digest("hex");
      const test = (hash: string) =>
        spawnSync(
          "/usr/bin/codesign",
          ["-v", "-R", `=anchor apple and certificate leaf = H"${hash}"`, "/bin/ls"],
          {
            encoding: "utf8",
            timeout: 60_000,
          },
        );
      const own = test(leaf);
      expect(own.status, own.stderr).toBe(0);
      const other = test(LEAF);
      expect(other.status, other.stderr).toBe(3);
      expect(other.stderr).toContain("failed to satisfy");
    });
  },
);

// ─── macOS: --verify --identity's checks, codesign -d answered by a shim ────
//
// A real ad-hoc build, so the real codesign verifies the signature and reads
// the entitlements, and the real segedit the embedded plist; only
// `codesign -d --verbose=4` answers with the fields a Developer ID signature
// would carry, and `codesign -v -R` answers 0 when the case says so (otherwise
// the real codesign runs it, and an ad-hoc build cannot satisfy it).

describe.skipIf(!DARWIN)("bob#356 V2b 1a — --verify --identity's checks (codesign -d shim)", () => {
  let adhoc = "";
  beforeAll(() => {
    adhoc = join(scratch, "verify-shim", "voice-launcher");
    mkdirSync(join(scratch, "verify-shim"));
    const build = spawnSync(BUILD, [adhoc], { encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
  }, 60_000);

  const developerId = (team: string) => `Developer ID Application: Example Person (${team})`;
  const details = (flags: string, authority: string, team: string) =>
    [
      `Identifier=${IDENTIFIER}`,
      "Format=Mach-O thin (arm64)",
      `CodeDirectory v=20500 size=1 flags=${flags} hashes=1+1 location=embedded`,
      "Signature size=9000",
      `Authority=${authority}`,
      "Authority=Developer ID Certification Authority",
      "Authority=Apple Root CA",
      `TeamIdentifier=${team}`,
      `CDHash=${"ab".repeat(20)}`,
      "",
    ].join("\n");

  function verifyWith(text: string, satisfied = false) {
    const copy = copyInputs({ team: TEAM, details: text, satisfied });
    return copy.run(["--verify", "--identity", LEAF, adhoc]);
  }

  it.each([
    [
      "ad-hoc flags",
      details("0x10002(adhoc,runtime)", developerId(TEAM), TEAM),
      "BUILD_NOT_DEVELOPER_ID",
    ],
    ["no runtime flag", details("0x0(none)", developerId(TEAM), TEAM), "BUILD_NOT_DEVELOPER_ID"],
    [
      "an Apple Development authority",
      details("0x10000(runtime)", `Apple Development: Example Person (${TEAM})`, TEAM),
      "BUILD_NOT_DEVELOPER_ID",
    ],
    [
      "an authority for another team",
      details("0x10000(runtime)", developerId(OTHER_TEAM), TEAM),
      "BUILD_TEAM_MISMATCH",
    ],
    [
      "another TeamIdentifier",
      details("0x10000(runtime)", developerId(TEAM), OTHER_TEAM),
      "BUILD_TEAM_MISMATCH",
    ],
    [
      "every field right, on a binary that cannot satisfy the requirement",
      details("0x10000(runtime)", developerId(TEAM), TEAM),
      "BUILD_REQUIREMENT_MISMATCH",
    ],
  ])("refuses a launcher with %s (%s)", (_name, text, code) => {
    const result = verifyWith(text);
    expect(result.stderr).toBe(refusal(code));
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
  });

  it("accepts a launcher that carries every field and satisfies the requirement, and prints its fingerprint, team, requirement and leaf", () => {
    const copy = copyInputs({
      team: TEAM,
      details: details("0x10000(runtime)", developerId(TEAM), TEAM),
      satisfied: true,
    });
    const result = copy.run(["--verify", "--identity", LEAF.toUpperCase(), adhoc]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const requirement = expectedRequirement(LEAF, TEAM);
    const sha256 = createHash("sha256").update(readFileSync(adhoc)).digest("hex");
    expect(result.stdout).toBe(
      `identifier=${IDENTIFIER}\ncdhash=${"ab".repeat(20)}\nsha256=${sha256}\nteamid=${TEAM}\nrequirement=${requirement}\nleaf=${LEAF}\n`,
    );
    expect(readFileSync(join(copy.dir, "requirement.args"), "utf8")).toBe(
      `-v\n-R\n=${requirement}\n${adhoc}\n`,
    );
  });
});

// ─── macOS, BOB_SIGNING_PROOFS=1: throwaway keychains, real security ────────

describe.skipIf(!SIGNING_PROOFS)(
  "bob#356 V2b 1a — Developer ID gates on real keychains (BOB_SIGNING_PROOFS)",
  () => {
    const PASSWORD = "throwaway-test-keychain";
    const keychains: string[] = [];
    let root = "";
    let self: Certificate;
    let local: Certificate;
    let lone: string;
    let pair: string;
    let localKeychain: string;

    /** `security <args>`; keychain is the file it names, checked first. */
    function security(keychain: string, args: string[]) {
      expect(existsSync(keychain), keychain).toBe(true);
      const result = spawnSync("/usr/bin/security", args, { encoding: "utf8", timeout: 60_000 });
      expect(result.status, `security ${args[0]}: ${result.stderr}`).toBe(0);
      return result;
    }

    /** A keychain under root holding one identity per certificate, unlocked. */
    function keychain(name: string, certificates: Certificate[]): string {
      const path = join(root, `${name}.keychain-db`);
      keychains.push(path);
      const created = spawnSync("/usr/bin/security", ["create-keychain", "-p", PASSWORD, path], {
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(created.status, created.stderr).toBe(0);
      security(path, ["unlock-keychain", "-p", PASSWORD, path]);
      for (const certificate of certificates) {
        const p12 = join(root, `${name}-${certificate.name}.p12`);
        openssl(
          [
            "pkcs12",
            "-export",
            "-inkey",
            certificate.key,
            "-in",
            join(root, "certs", `${certificate.name}.pem`),
            "-out",
            p12,
            "-passout",
            `pass:${PASSWORD}`,
          ],
          root,
        );
        security(path, [
          "import",
          p12,
          "-k",
          path,
          "-P",
          PASSWORD,
          "-T",
          "/usr/bin/codesign",
          "-x",
        ]);
      }
      security(path, [
        "set-key-partition-list",
        "-S",
        "apple-tool:,apple:",
        "-s",
        "-k",
        PASSWORD,
        path,
      ]);
      return path;
    }

    function deleteKeychains() {
      for (const path of keychains.splice(0)) {
        if (existsSync(path)) spawnSync("/usr/bin/security", ["delete-keychain", path]);
      }
    }

    beforeAll(() => {
      const temp = process.env.RUNNER_TEMP;
      expect(temp, "BOB_SIGNING_PROOFS creates keychains only under $RUNNER_TEMP").toBeTruthy();
      root = realpathSync(mkdtempSync(join(temp as string, "rv-signing-")));
      process.on("exit", deleteKeychains);
      const certs = join(root, "certs");
      self = selfSigned(certs, "self", { cn: "Voice Launcher Test Signing", ou: TEAM });
      const second = selfSigned(certs, "second", { cn: "Voice Launcher Test Second", ou: TEAM });
      local = localCA(join(root, "ca")).issue("local", DEVELOPER_ID);
      copyFileSync(join(root, "ca", "local.pem"), join(certs, "local.pem"));
      lone = keychain("lone", [self]);
      pair = keychain("pair", [self, second]);
      localKeychain = keychain("local", [local]);
    }, 120_000);

    afterAll(() => {
      deleteKeychains();
      if (root) rmSync(root, { recursive: true, force: true });
    });

    const unlock = (path: string) => security(path, ["unlock-keychain", "-p", PASSWORD, path]);

    /** A Developer ID build of a TEAM_ID copy with this keychain; it writes nothing. */
    function developerIdBuild(identity: Certificate, path: string) {
      unlock(path);
      const copy = copyInputs({ team: TEAM });
      const target = join(copy.dir, "out");
      expect(existsSync(path)).toBe(true);
      const result = copy.run(["--identity", identity.sha1, "--keychain", path, target]);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(existsSync(target)).toBe(false);
      return result;
    }

    it("refuses a self-signed code-signing identity as not Developer ID (BUILD_NOT_DEVELOPER_ID)", () => {
      expect(developerIdBuild(self, lone).stderr).toBe(refusal("BUILD_NOT_DEVELOPER_ID"));
    }, 120_000);

    it("refuses a keychain holding two code-signing identities (BUILD_IDENTITY_NOT_UNIQUE)", () => {
      expect(developerIdBuild(self, pair).stderr).toBe(refusal("BUILD_IDENTITY_NOT_UNIQUE"));
    }, 120_000);

    it("refuses a Developer ID-named identity from a CA macOS does not trust, after every certificate gate passed (BUILD_IDENTITY_INVALID)", () => {
      expect(developerIdBuild(local, localKeychain).stderr).toBe(refusal("BUILD_IDENTITY_INVALID"));
    }, 120_000);

    it("signs with the build's own codesign command line: the keychain off the search list finds no identity, the build puts it on, signs, and sets the list back", () => {
      const searchList = () =>
        spawnSync("/usr/bin/security", ["list-keychains", "-d", "user"], { encoding: "utf8" })
          .stdout;
      const before = searchList();
      expect(before).not.toContain(lone);
      unlock(lone);
      // codesign alone, --keychain or not, finds no identity off the list.
      const binary = join(root, "unlisted-voice-launcher");
      const built = spawnSync(BUILD, [binary], { encoding: "utf8" });
      expect(built.status, built.stderr).toBe(0);
      expect(existsSync(lone)).toBe(true);
      const unlisted = spawnSync(
        "/usr/bin/codesign",
        ["-f", "-s", self.sha1, "--keychain", lone, binary],
        { encoding: "utf8", timeout: 60_000 },
      );
      expect(unlisted.status).toBe(1);
      expect(unlisted.stderr).toContain("no identity found");
      // The identity and certificate gates need an Apple-issued identity and
      // verify() an Apple-anchored signature: this copy skips those two calls,
      // so its search-list handling, signing line and exit run as written.
      const copy = copyInputs({ team: TEAM });
      const text = readFileSync(copy.script, "utf8");
      expect(text.split("\n\tcheck_identity\n").length - 1).toBe(1);
      expect(text.split('\nverify "$BINARY"\n').length - 1).toBe(1);
      writeFileSync(
        copy.script,
        text
          .replace("\n\tcheck_identity\n", "\n\tNOTAFTER=2099-01-01T00:00:00Z\n")
          .replace('\nverify "$BINARY"\n', "\ncdhash=unverified sha256=unverified\n"),
      );
      const target = join(root, "signed-voice-launcher");
      expect(existsSync(lone)).toBe(true);
      const result = copy.run(["--identity", self.sha1, "--keychain", lone, target]);
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(searchList()).toBe(before);
      const details = spawnSync("/usr/bin/codesign", ["-d", "--verbose=4", target], {
        encoding: "utf8",
      }).stderr;
      expect(details).toMatch(/^CodeDirectory .*flags=0x[0-9a-f]+\(runtime\) /m);
      expect(details).not.toContain("adhoc");
      expect(details).toContain(`Identifier=${IDENTIFIER}\n`);
      expect(details).toContain("Authority=Voice Launcher Test Signing\n");
      const designated = spawnSync("/usr/bin/codesign", ["-d", "-r-", target], {
        encoding: "utf8",
      });
      expect(designated.status, designated.stderr).toBe(0);
      const compiled = spawnSync(
        "/usr/bin/csreq",
        [`-r=designated => ${expectedRequirement(self.sha1, TEAM)}`, "-t"],
        { encoding: "utf8" },
      );
      expect(compiled.status, compiled.stderr).toBe(0);
      expect(designated.stdout).toBe(compiled.stdout);
      const test = (hash: string) =>
        spawnSync(
          "/usr/bin/codesign",
          ["-v", "-R", `=identifier "${IDENTIFIER}" and certificate leaf = H"${hash}"`, target],
          { encoding: "utf8" },
        );
      const own = test(self.sha1);
      expect(own.status, own.stderr).toBe(0);
      const other = test(LEAF);
      expect(other.status).toBe(3);
      expect(other.stderr).toContain("failed to satisfy");
    }, 300_000);
  },
);
