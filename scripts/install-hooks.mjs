import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

// `pnpm install` runs this as the `prepare` step. A checkout has `.git`; an image build or a published archive does not,
// and then there is nothing to wire.
export function installHooks(root = ".") {
  if (!existsSync(`${root}/.git`)) return false;
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: root, stdio: "inherit" });
  return true;
}

if (import.meta.main) installHooks();
