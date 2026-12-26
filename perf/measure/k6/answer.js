// What a scenario reads out of an answer. It imports nothing from k6, so the script and its tests load the same code.

// The pool's wait of 5 s and the statement timeout of 30 s: nothing the app answers takes longer.
export const ANSWER_LIMIT_MS = 35_000;

/** What starts a failed request's line, and how many lines one run keeps. */
export const FAILED_MARK = "failed request";
export const FAILED_LINES = 50;

const IDS = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export const routeOf = (method, path) => `${method} ${path.replace(IDS, "{id}").split("?")[0]}`;

/** The trace of one failed request: its time, route, status or the client's error, and the app's error code. */
export function failedLine({ time, route, status, error, body }) {
  const said = status === 0 ? ` error=${String(error).replace(IDS, "{id}")}` : "";
  return `${FAILED_MARK} at=${time} route=${route} status=${status} code=${codeOf(body)}${said}`;
}

function codeOf(body) {
  try {
    return JSON.parse(body)?.error?.code ?? "none";
  } catch (error) {
    if (error instanceof SyntaxError) return "none";
    throw error;
  }
}

/**
 * A request's latency as its caller waited for it. k6 leaves the wait for a connection out of `duration`; `blocked` holds
 * that wait, the connecting included (lib/netext/httpext/tracer.go).
 */
export const latencyOf = (timings) => timings.duration + timings.blocked;

// k6's code for a request that passed the time its caller gave it.
const REQUEST_TIMEOUT = 1050;

/** Whether the client left before an answer came. */
export const gaveUp = (answer) => answer.error_code === REQUEST_TIMEOUT;

/**
 * The `data` of a JSON answer, or null when the request failed (a status of 400 or more, or none at all), the body is not
 * JSON, or it has no `data`. The caller ends its iteration on null instead of reading a field of nothing.
 */
export function dataFrom(status, body) {
  if (status === 0 || status >= 400) return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === "object" && parsed.data ? parsed.data : null;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}
