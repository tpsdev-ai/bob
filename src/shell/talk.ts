// bob#613: `bob talk <agent>`. The owner asks about mail and calendars in a terminal, and this
// process answers there (private-answers.ts). It needs no running agent. Its two locks, on the
// talk and on the Google journal, are the kernel's and end with this process, so an end does not
// wait for the answer it cuts short.

import { fstatSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { UsageError } from "./argv.js";
import { readBuildInfo } from "./build-info.js";
import { openLocked } from "./google-broker/journal.js";
import { googlePolicyDir, grantIsCurrent, readGooglePolicy } from "./google-broker/policy.js";
import { type AnswerQuestion, createPrivateAnswers, NO_ANSWER_LINE } from "./private-answers.js";
import type { ProviderRegistry } from "./provider-registry.js";
import { providerRowNames, resolveRunConfig } from "./run.js";
import { TrailRecorder } from "./trail/record.js";

/** How long a talk waits for a question. */
const IDLE_MS = 10 * 60_000;
/** How often a dot shows that the answer is on its way. */
const DOT_MS = 8_000;

/** Where a talk reads the questions and writes the answers. */
export interface TalkStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream & { readonly columns?: number };
}

export interface TalkOptions {
  readonly name: string;
  readonly agentsRoot?: string;
  readonly registry?: ProviderRegistry;
  // Test seams.
  readonly hostRoot?: string;
  readonly answers?: typeof createPrivateAnswers;
  readonly lock?: (path: string) => void;
}

/** `text` without control, format, unassigned and ignorable characters, and with a space after a
 *  colon between a letter and a non-space, and after a dot before a letter and another letter
 *  or combining mark: most addresses are no links then. */
const clean = (text: string): string =>
  text
    .normalize("NFC")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[^\P{C}\n]|\p{DI}/gu, "")
    .replace(/(?<=\p{L}):(?=\S)|[.\u3002\uFF0E\uFF61](?=\p{L}[\p{L}\p{M}])/gu, "$& ")
    .trim();

/**
 * The bytes that show `text`, with two spaces before each line: the left edge is the prompt's.
 * Lines are cut to the width that pi-tui counts. A terminal can count otherwise, so it is told
 * not to wrap them.
 */
export function terminalText(text: string, columns: number): string {
  const lines = clean(text)
    .split("\n")
    .flatMap((line) => wrapTextWithAnsi(line, Math.max(2, columns - 2)));
  return `\u001B[?7l${lines.map((line) => `  ${line}\n`).join("")}\u001B[?7h`;
}

/** One talk at a time: the lock is held until this process ends. */
function lockTalk(path: string): void {
  if (process.platform !== "darwin") {
    throw new Error("bob: bob talk runs on macOS");
  }
  try {
    openLocked(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EAGAIN") throw err;
    throw new Error("bob: another talk with this agent is open; end it first");
  }
}

/** Runs the talk until it ends; the exit code. The caller then ends the process. */
export async function runTalk(options: TalkOptions): Promise<number> {
  const { name, registry, hostRoot } = options;
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY || fstatSync(stdin.fd).rdev !== fstatSync(stdout.fd).rdev) {
    throw new UsageError(
      "talk needs one terminal for the questions and the answers, not a pipe or a file (over SSH: ssh -t)",
    );
  }
  const agentsRoot = options.agentsRoot ?? join(homedir(), "agents");
  const run = resolveRunConfig({ name, agentsRoot, registry, hostRoot });
  const google = run.config.googleSetPoint;
  const granted = google && readGooglePolicy(google.hostRoot, name);
  if (google === undefined || granted === undefined) {
    throw new Error(`bob: agent "${name}" has no Google grant; bob google setup makes one`);
  }
  let current = true;
  /** Whether the grant is still the one from the start. After a no, here or in a read, it stays no. */
  const isCurrent = (): boolean => {
    current &&= grantIsCurrent(google.hostRoot, granted);
    return current;
  };
  (options.lock ?? lockTalk)(join(googlePolicyDir(google.hostRoot, name), "talk.lock"));
  // bob#625: a talk is a process of its own, with a start, a stop and one turn for each question.
  const trail = new TrailRecorder({ agent: name });
  trail.setProviders(providerRowNames(run, registry));
  const answer = (options.answers ?? createPrivateAnswers)({
    google,
    granted,
    settings: run.privateAnswers,
    flair: run.flairBootstrapTarget,
    registry,
    trail,
    grantLost: () => {
      current = false;
    },
  });
  trail.start({ ver: readBuildInfo().version, pid: process.pid });
  let code = 1;
  try {
    code = await converse(name, answer, isCurrent, trail);
  } finally {
    trail.stop(code);
    trail.close();
  }
  return code;
}

/** The questions-and-answers loop. Exported so a test drives it without a terminal. */
export async function converse(
  name: string,
  answer: AnswerQuestion,
  isCurrent: () => boolean,
  trail: TrailRecorder | undefined = undefined,
  streams: TalkStreams = { input: process.stdin, output: process.stdout },
): Promise<number> {
  const { input, output } = streams;
  const lines = createInterface({ input, output, prompt: "> ", historySize: 0 });
  let over = false;
  /** Whether the typed line is on the screen: a text takes its place until the next prompt. */
  let drawn = true;
  let finish = (_code: number): void => {};
  const finished = new Promise<number>((resolve) => {
    finish = resolve;
  });
  /** Writes the end of the question that is open in the trail, once. */
  let endTurn = (_res: string): void => {};
  const end = (code: number): void => {
    over = true;
    endTurn("cut-off");
    finish(code);
    lines.close();
  };
  // Ctrl-C, Ctrl-D on an empty line, or a terminal that is gone.
  lines.on("close", () => end(0));
  // Ignore Ctrl-Z so readline stays in raw mode.
  lines.on("SIGTSTP", () => {});
  lines.on("line", (line) => {
    if (line.trim() === "exit") end(0);
  });

  /** Writes over the prompt and what is typed there; the next prompt shows that again. */
  const say = (text: string): void => {
    if (over) return;
    const rows = drawn ? lines.getCursorPos().rows : 0;
    drawn = false;
    const up = rows > 0 ? `\u001B[${rows}A` : "";
    output.write(`${up}\r\u001B[J${terminalText(text, output.columns || 80)}`);
    // readline would go up by the rows of what was typed before, over the text.
    Object.assign(lines, { prevRows: 0 });
  };
  const ask = async (question: string): Promise<void> => {
    // One question is one admission: its token is live until the answer has settled.
    let token: object | undefined = {};
    const admission = {
      readAdmittedOrigin: () => (isCurrent() ? ({ kind: "talk" } as const) : undefined),
      activeAdmission: () => (over ? undefined : token),
    };
    const dot = (): void => {
      if (!over) output.write(".");
    };
    dot();
    const dots = setInterval(dot, DOT_MS);
    let shown = false;
    const show = (text: string): void => {
      clearInterval(dots);
      if (over || !isCurrent()) return;
      shown = clean(text) !== "";
      say(shown ? text : `${NO_ANSWER_LINE}\n(empty answer)`);
    };
    // bob#625: one `talk` turn per question. Step B: the question is an
    // arrival, and the turn carries its number. The lookups inside are not in
    // the trail yet.
    const arrival = trail?.record("in", { org: "talk", state: "taken" });
    const turn = trail?.record(
      "turn",
      { org: "talk" },
      arrival !== undefined ? { step: arrival } : {},
    );
    endTurn = (res) => {
      endTurn = () => {};
      trail?.record("turn.end", { org: "talk", res }, turn !== undefined ? { turn } : {});
    };
    const asked = () => answer(admission, question, show);
    let res = "failed";
    let reason: string | undefined;
    try {
      reason = await (trail === undefined || turn === undefined
        ? asked()
        : trail.runInTurn(turn, asked));
      if (reason === "time limit") res = "timeout";
      else if (reason === undefined && shown) res = "ok";
    } finally {
      token = undefined;
      clearInterval(dots);
      endTurn(res);
    }
    if (reason !== undefined && isCurrent()) say(`(${reason})`);
  };
  const questions = async (): Promise<number> => {
    let idle: ReturnType<typeof setTimeout> | undefined;
    const wait = (): void => {
      idle = setTimeout(() => {
        say("No question for ten minutes: the talk ends.");
        end(0);
      }, IDLE_MS);
    };
    wait();
    lines.prompt();
    for await (const line of lines) {
      const question = line.trim();
      if (question !== "" && !over) {
        clearTimeout(idle);
        if (isCurrent()) await ask(question);
        if (!isCurrent()) {
          say("The Google grant has changed or ended: the talk ends.");
          end(1);
        }
        wait();
      }
      if (over) break;
      lines.prompt(true);
      drawn = true;
    }
    return await finished;
  };
  output.write(
    `Private talk with ${name} (bob ${readBuildInfo().version}). bob saves no question and no answer. A question does not know the one before. "exit" ends the talk.\n`,
  );
  return await Promise.race([finished, questions()]);
}
