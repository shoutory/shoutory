import { environmentOf, KEY_VARIABLE, SERVER_VARIABLE } from "./auth/environment.js";
import type { Session } from "./auth/refresh.js";
import { readCredential } from "./auth/store.js";
import { type Answer, type Command, readLine, textFlag } from "./command.js";
import { channelsConnect, channelsList } from "./commands/channels.js";
import { postsEdit } from "./commands/edit.js";
import { mcpConnect } from "./commands/mcp-connect.js";
import { mediaImport, mediaUpload } from "./commands/media.js";
import {
  postsCreate,
  postsDelete,
  postsList,
  postsResume,
  postsSchedule,
  postsStatus,
} from "./commands/posts.js";
import { postsPublish, postsUnschedule } from "./commands/publish.js";
import { login, logout, whoami } from "./commands/session.js";
import { postsValidate } from "./commands/validate.js";
import { CliError, EXIT } from "./errors.js";
import { BrokenOff, SIGN_IN_AGAIN } from "./http.js";
import { jsonText, printable } from "./output.js";

export const COMMANDS: readonly Command[] = [
  login,
  logout,
  whoami,
  channelsList,
  channelsConnect,
  postsCreate,
  postsSchedule,
  postsList,
  postsStatus,
  postsDelete,
  postsResume,
  postsPublish,
  postsUnschedule,
  postsEdit,
  postsValidate,
  mediaUpload,
  mediaImport,
  mcpConnect,
];

export interface Deps extends Session {
  readonly stdin: () => Promise<string>;
  /** Whether standard input is typed by a person, and so shown as it is typed. */
  readonly stdinIsTerminal?: boolean;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  /** Asks the person a question; absent where there is nobody to answer. */
  readonly ask?: (question: string) => Promise<string>;
}

const HELP = [
  "shoutory-cli <command>",
  ...COMMANDS.map((command) => `  ${command.usage}`),
  "Every command takes --json.",
  `With ${KEY_VARIABLE} set, ${SERVER_VARIABLE} or --server <url> names the server.`,
];

const writeLines = (write: (text: string) => void, lines: readonly string[]) =>
  write(lines.map((line) => `${printable(line)}\n`).join(""));

function report(deps: Deps, answer: Answer, json: boolean): void {
  if (json) deps.stdout(`${jsonText(answer.json)}\n`);
  else writeLines(deps.stdout, answer.lines);
}

/** What may be said about a failure; anything unforeseen may carry a secret, so only its kind is told. */
function described(error: Error): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof BrokenOff) return new CliError(EXIT.other, "the server's answer could not be read");
  if (error instanceof TypeError && error.cause !== undefined) {
    return new CliError(EXIT.other, "the server could not be reached");
  }
  if (error.name === "TimeoutError") return new CliError(EXIT.other, "the server did not answer in time");
  const { code } = error as NodeJS.ErrnoException;
  return new CliError(EXIT.other, `the command failed (${code ?? error.name})`);
}

function fail(deps: Deps, argv: readonly string[], error: unknown): number {
  if (!(error instanceof Error)) throw error;
  const failure = described(error);
  // A key from the environment is not a sign-in, so signing in again would change nothing.
  const fromVariable = Boolean(deps.env[KEY_VARIABLE]?.trim());
  const refused = `Check the key in ${KEY_VARIABLE}, or make a new one in Shoutory.`;
  const details = failure.details.map((line) => (fromVariable && line === SIGN_IN_AGAIN ? refused : line));
  const lines = [`error: ${failure.message}`, ...details];
  if (failure.exit === EXIT.usage && argv.some((word) => word.includes("shy_"))) {
    lines.push("A key typed on the command line stays in your shell history: rotate this key.");
  }
  writeLines(deps.stderr, lines);
  return failure.exit;
}

/** Told before a command that would otherwise have used the stored sign-in. */
async function noteKey(deps: Deps): Promise<void> {
  if (environmentOf(deps.env).key === undefined) return;
  // A store that cannot be read or found holds nothing the person would miss.
  const stored = await readCredential(deps).catch((error: unknown) => {
    if (error instanceof CliError) return undefined;
    throw error;
  });
  if (stored !== undefined)
    writeLines(deps.stderr, [`Using the key in ${KEY_VARIABLE}, not the stored sign-in.`]);
}

export async function runCli(argv: readonly string[], deps: Deps): Promise<number> {
  if (argv[0] === "--help") {
    writeLines(deps.stdout, HELP);
    return EXIT.ok;
  }
  if (argv.includes("--help")) {
    const asked = COMMANDS.find((one) => one.name.split(" ").every((word, at) => argv[at] === word));
    writeLines(deps.stdout, asked ? [`usage: shoutory-cli ${asked.usage}`] : HELP);
    return EXIT.ok;
  }
  try {
    const { command, input } = readLine(COMMANDS, argv);
    const json = input.flags.json === true;
    const say = (line: string) => writeLines(json ? deps.stderr : deps.stdout, [line]);
    if (command.routes.length > 0) await noteKey(deps);
    const server = textFlag(input, "server");
    const context = { ...deps, say, ...(server === undefined ? {} : { server }) };
    const answer = await command.run(input, context);
    report(deps, answer, json);
    return answer.exit ?? EXIT.ok;
  } catch (error) {
    return fail(deps, argv, error);
  }
}
