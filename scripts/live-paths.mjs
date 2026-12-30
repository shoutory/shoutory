import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// The native call also turns a `\\?\` form and a short name of Windows into the usual one.
const rootPath = realpathSync.native(fileURLToPath(new URL("../", import.meta.url)));

// The path with the links of its existing part resolved; nothing for a link that leads nowhere.
function realOf(absolute) {
  let found = absolute;
  while (lstatSync(found, { throwIfNoEntry: false }) === undefined && dirname(found) !== found)
    found = dirname(found);
  const rest = relative(found, absolute);
  try {
    return join(realpathSync.native(found), rest);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

const isOutside = (path) => {
  const from = relative(rootPath, path);
  return from === ".." || from.startsWith(`..${sep}`) || isAbsolute(from);
};

// A credential file and a state file hold secrets and ids: neither may sit inside the repository.
export function outsideRepository(path, name, fail) {
  if (path === undefined) return fail(`${name} is required`);
  const absolute = resolve(path);
  const real = realOf(absolute);
  if (real === undefined || !isOutside(real)) return fail(`${name} must be outside the repository`);
  return absolute;
}
