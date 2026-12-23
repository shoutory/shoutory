import { parseArgs } from "node:util";
import type { Deps } from "./cli.js";
import { CliError, EXIT, type ExitCode } from "./errors.js";

type Option = { readonly type: "string" | "boolean"; readonly multiple?: boolean };

export interface Input {
  readonly flags: Readonly<Record<string, string | boolean | (string | boolean)[] | undefined>>;
  readonly args: readonly string[];
}

export interface Context extends Deps {
  /** Progress for the person, kept off standard output when that carries a JSON document. */
  readonly say: (line: string) => void;
  /** The server named with `--server`, for a run that signs in with a key from the environment. */
  readonly server?: string;
}

export interface Answer {
  /** What `--json` prints. */
  readonly json: unknown;
  /** What is printed otherwise, one entry per line. */
  readonly lines: readonly string[];
  /** The exit code of an answer that was given and is not a success; 0 when absent. */
  readonly exit?: ExitCode;
}

export interface Command {
  readonly name: string;
  readonly usage: string;
  readonly options: Readonly<Record<string, Option>>;
  /** Names of the positional arguments, all required. */
  readonly args: readonly string[];
  /** The documented routes the command calls; empty for one that only signs in or edits local files. */
  readonly routes: readonly string[];
  readonly run: (input: Input, context: Context) => Promise<Answer>;
}

export function textFlag(input: Input, name: string): string | undefined {
  const value = input.flags[name];
  return typeof value === "string" ? value : undefined;
}

/** Every value of a flag that may be repeated. */
export function textFlags(input: Input, name: string): string[] {
  const value = input.flags[name];
  return Array.isArray(value) ? value.filter((one) => typeof one === "string") : [];
}

const unreadable = (command?: Command) =>
  new CliError(
    EXIT.usage,
    "the command line could not be read; run shoutory-cli --help",
    command === undefined ? [] : [`usage: shoutory-cli ${command.usage}`],
  );

function parsed(command: Command, rest: readonly string[]): Input {
  try {
    const { values, positionals } = parseArgs({
      args: [...rest],
      options: { ...command.options, json: { type: "boolean" }, server: { type: "string" } },
      allowPositionals: command.args.length > 0,
      strict: true,
    });
    if (positionals.length !== command.args.length) throw unreadable(command);
    return { flags: values, args: positionals };
  } catch (error) {
    // The parser's own message repeats what was typed, which may be a key.
    if (error instanceof CliError) throw error;
    if (error instanceof TypeError) throw unreadable(command);
    throw error;
  }
}

/** The command a line names, and its flags and arguments. */
export function readLine(commands: readonly Command[], argv: readonly string[]) {
  const command = commands.find((one) => one.name.split(" ").every((word, index) => argv[index] === word));
  if (command === undefined) throw unreadable();
  return { command, input: parsed(command, argv.slice(command.name.split(" ").length)) };
}
