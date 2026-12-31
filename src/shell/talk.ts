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
import {
  googlePolicyDir,
  grantIsCurrent,
  readGooglePolicy,
  withGooglePolicyLock,
} from "./google-broker/policy.js";
import { needsSignIn } from "./google-broker/read-services.js";
import { openLocked } from "./google-broker/store.js";
import type { GoogleEgress } from "./google-broker/transport.js";
import { type AnswerQuestion, createPrivateAnswers, NO_ANSWER_LINE } from "./private-answers.js";
import { startPrivateModel } from "./private-model.js";
import type { ProviderRegistry } from "./provider-registry.js";
import { resolveRunConfig } from "./run.js";
import { openTrail, type TrailRecorder, type TrailTurn } from "./trail/record.js";

/** How long a talk waits for a question. */
const IDLE_MS = 10 * 60_000;
/** How often a dot shows that the answer is on its way. */
const DOT_MS = 8_000;

/** The exit code of a talk that needs a sign-in at Google; `bob talk --ssh` tries one then. */
export const SIGN_IN_NEEDED = 77;

/** What a talk says when it starts without a grant or with a revoked one, for an agent that can have one,
 * or finds that the refresh token is missing or refused while the grant is still the one from the start. */
export function noAccess(name: string): string {
  return `bob needs a sign-in at Google for the mail and calendars of ${name}: "bob talk --ssh <login>" on your own computer, or "bob google setup" on the agent's.`;
}

/** What the talk says when its model program is gone. */
const programEnded = (name: string, last: string): string =>
  `The talk's model program has ended. ${last}`.trimEnd() +
  `\nStart the talk again. If that does not help: "bob doctor ${name}" checks the setup.`;

const LAPSED = "The Google grant has changed or ended: the talk ends.";

/** `converse` sets `end`: the talk says the text and ends with the code. */
type Ending = { end: (text: string, code: number) => void };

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
  readonly egress?: GoogleEgress;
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
  if (google === undefined) {
    throw new Error(`bob: an agent with the name "${name}" can have no Google grant`);
  }
  const granted = readGooglePolicy(google.hostRoot, name);
  if (granted?.status === "revoking") {
    throw new Error(
      `bob: the Google grant of "${name}" is revoking; finish it with bob google revoke`,
    );
  }
  if (granted?.status !== "active") {
    console.log(noAccess(name));
    return SIGN_IN_NEEDED;
  }
  let current = true;
  /** Whether the grant is still the one from the start. After a no, here or in a read, it stays no. */
  const isCurrent = (): boolean => {
    current &&= grantIsCurrent(google.hostRoot, granted);
    return current;
  };
  (options.lock ?? lockTalk)(join(googlePolicyDir(google.hostRoot, name), "talk.lock"));
  // Taking this lock removes what a killed sign-in or revoke left: a file that can hold a token.
  await withGooglePolicyLock(google.hostRoot, name, () => {});
  // bob#625: a talk is a process of its own, with one turn for each question.
  const trail = openTrail({ agent: name });
  /** `converse` sets `end`. What calls it comes later: Google's answer, or the end of the program. */
  const talk: Ending = { end: () => {} };
  // `bob talk --ssh` tries a sign-in after 77. But not over a revoke that began in the meantime, whose
  // own request can be why Google refuses the token.
  const accessEnded = () =>
    isCurrent() ? talk.end(noAccess(name), SIGN_IN_NEEDED) : talk.end(LAPSED, 1);
  // The prompt does not wait for the model either: it is loaded while the first question is typed.
  const { server: program, contextWindow } = run.privateAnswers ?? {};
  const server =
    program &&
    contextWindow !== undefined &&
    startPrivateModel(program, contextWindow, (last) => talk.end(programEnded(name, last), 1));
  const answer = (options.answers ?? createPrivateAnswers)({
    google,
    granted,
    settings: run.privateAnswers,
    registry,
    trail,
    grantLost: () => {
      current = false;
    },
    accessEnded,
    ...(server ? { server } : {}),
  });
  // A token in the grant's file is tried at Google now, while the prompt is up already. A grant with
  // its tokens in the keychain is not tried: that shows when a question first needs one.
  void needsSignIn(google.hostRoot, granted, options.egress).then(
    (ended) => ended && accessEnded(),
    () => {},
  );
  return await converse(name, answer, isCurrent, trail, undefined, talk);
}

/** The questions-and-answers loop. Exported so a test drives it without a terminal. */
export async function converse(
  name: string,
  answer: AnswerQuestion,
  isCurrent: () => boolean,
  trail: TrailRecorder,
  streams: TalkStreams = { input: process.stdin, output: process.stdout },
  talk: Ending = { end: () => {} },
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
  // A sign-in is needed, the grant has changed or ended, or the talk's model program is gone.
  talk.end = (text, code) => {
    say(text);
    end(code);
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
      if (!isCurrent()) return;
      shown = clean(text) !== "";
      say(shown ? text : `${NO_ANSWER_LINE}\n(empty answer)`);
    };
    // bob#625: one `talk` turn per question; model calls and lookups run inside it.
    const turn: TrailTurn = { n: trail.record("turn", { org: "talk" }) };
    endTurn = (res) => {
      endTurn = () => {};
      trail.endTurn(turn, { org: "talk", res });
    };
    let res = "failed";
    let reason: string | undefined;
    try {
      reason = await trail.runInTurn(turn, () => answer(admission, question, show));
      if (reason === "time limit") res = "timeout";
      else if (reason === undefined && shown) res = "ok";
    } finally {
      token = undefined;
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
        if (!isCurrent()) talk.end(LAPSED, 1);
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
