// What a scenario reads out of an answer. It imports nothing from k6, so the script and its tests load the same code.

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
