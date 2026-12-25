import { readFileSync } from "node:fs";
import { z } from "zod";

const rootPackage = z.object({ version: z.string().min(1).max(64) });

/** Null when the file is missing or has no version, so a screen says "not available" instead of a guess. */
export function readVersion(): string | null {
  try {
    const text = readFileSync(new URL("../../../../package.json", import.meta.url), "utf8");
    const parsed = rootPackage.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.version : null;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
}
