import type { Context, Input } from "../command.js";
import { CliError, EXIT } from "../errors.js";

export interface Act {
  readonly verb: string;
  readonly done: string;
}

/** Ends the command before anything is sent where nobody can confirm and `--yes` was not given. */
export function mayConfirm(input: Input, context: Context, { verb }: Act): void {
  if (input.flags.yes === true || context.ask !== undefined) return;
  throw new CliError(EXIT.usage, `there is nobody to confirm with; add --yes to ${verb}`);
}

/** Typed back by the person, or `--yes` where there is nobody to type it. */
export async function confirmed(input: Input, context: Context, id: string, act: Act): Promise<void> {
  mayConfirm(input, context, act);
  if (input.flags.yes === true || context.ask === undefined) return;
  const typed = await context.ask(`Type ${id} to ${act.verb} this post: `);
  if (typed.trim() !== id) {
    throw new CliError(EXIT.usage, `that is not the post id; nothing was ${act.done}`);
  }
}
