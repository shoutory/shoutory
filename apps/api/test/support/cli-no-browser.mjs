// Loaded into the command line's process by the tests: a detached start is the browser opener, and no test may open a
// page on the computer it runs on. It answers as a started program and starts nothing.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";

const real = childProcess.spawn;
childProcess.spawn = (file, args, options) => {
  if (!options?.detached) return real(file, args, options);
  const child = Object.assign(new EventEmitter(), { unref: () => undefined });
  process.nextTick(() => child.emit("spawn"));
  return child;
};
syncBuiltinESMExports();
