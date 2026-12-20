import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { STATE_DIR } from "./stack";

const STEP_MS = 30_000;
// Each Playwright project runs in a worker of its own, and the server accepts a code once per user, so the steps
// already spent are kept in a file every worker reads.
const USED = `${STATE_DIR}/totp-steps.json`;

function readUsed(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(USED, "utf8")) as Record<string, number>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

// The server accepts a code once per user and also the next step's code (a window of one), so a second call takes the
// next step's code instead of waiting for the clock. A third call inside the same step fails at once.
export async function nextTotp(secret: string): Promise<string> {
  const used = readUsed();
  const current = Math.floor(Date.now() / STEP_MS);
  const step = Math.max(current, (used[secret] ?? -1) + 1);
  if (step > current + 1)
    throw new Error("no unused code is accepted yet: three codes within one 30-second step");
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(USED, JSON.stringify({ ...used, [secret]: step }));
  return createOTP(base32.decode(secret)).hotp(step);
}
