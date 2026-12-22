import type { Session } from "./auth/refresh.js";
import { type Answer, type Command, readLine } from "./command.js";
import { channelsConnect, channelsList } from "./commands/channels.js";
import { mcpConnect } from "./commands/mcp-connect.js";
import { mediaUpload } from "./commands/media.js";
import {
  postsCreate,
  postsDelete,
  postsList,
  postsResume,
  postsSchedule,
  postsStatus,
} from "./commands/posts.js";
import { login, logout, whoami } from "./commands/session.js";
import { CliError, EXIT } from "./errors.js";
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
  mediaUpload,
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
  const lines = [`error: ${failure.message}`, ...failure.details];
  if (failure.exit === EXIT.usage && argv.some((word) => word.includes("shy_"))) {
    lines.push("A key typed on the command line stays in your shell history: rotate this key.");
  }
  writeLines(deps.stderr, lines);
  return failure.exit;
}

export async function runCli(argv: readonly string[], deps: Deps): Promise<number> {
  if (argv[0] === "--help") {
    writeLines(deps.stdout, HELP);
    return EXIT.ok;
  }
  try {
    const { command, input } = readLine(COMMANDS, argv);
    const json = input.flags.json === true;
    const say = (line: string) => writeLines(json ? deps.stderr : deps.stdout, [line]);
    report(deps, await command.run(input, { ...deps, say }), json);
    return EXIT.ok;
  } catch (error) {
    return fail(deps, argv, error);
  }
}
