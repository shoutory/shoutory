export const EXIT = {
  ok: 0,
  other: 1,
  usage: 2,
  signedOut: 3,
  refused: 4,
  notFound: 5,
  invalid: 6,
  rateLimited: 7,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/** A failure whose message is safe to print as it is. */
export class CliError extends Error {
  constructor(
    readonly exit: ExitCode,
    message: string,
    readonly details: readonly string[] = [],
  ) {
    super(message);
  }
}

const STATUS_EXITS: Readonly<Record<number, ExitCode>> = {
  400: EXIT.invalid,
  401: EXIT.signedOut,
  403: EXIT.refused,
  404: EXIT.notFound,
  409: EXIT.invalid,
  412: EXIT.invalid,
  422: EXIT.invalid,
  429: EXIT.rateLimited,
};

export function exitForStatus(status: number): ExitCode {
  return STATUS_EXITS[status] ?? EXIT.other;
}
