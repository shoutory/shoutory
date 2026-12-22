#!/usr/bin/env node
import { homedir } from "node:os";
import { createInterface } from "node:readline/promises";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { runCli } from "./cli.js";
import { systemTransport } from "./http.js";
import { runProgram } from "./programs.js";

async function ask(question: string): Promise<string> {
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await terminal.question(question);
  } finally {
    terminal.close();
  }
}

process.exitCode = await runCli(process.argv.slice(2), {
  env: process.env,
  platform: process.platform,
  home: homedir(),
  run: runProgram,
  transport: systemTransport,
  now: Date.now,
  sleep: (milliseconds) => sleep(milliseconds),
  stdin: () => text(process.stdin),
  stdinIsTerminal: process.stdin.isTTY === true,
  stdout: (chunk) => void process.stdout.write(chunk),
  stderr: (chunk) => void process.stderr.write(chunk),
  ...(process.stdin.isTTY && process.stderr.isTTY ? { ask } : {}),
});
