const MOST_CHARACTERS = 200;

/** A provider's id as it may be stored: PostgreSQL takes no NUL, and nothing bounds what a server sends. */
function cleanId(id: string): string | null {
  const kept = Array.from(id.replace(/\p{Cc}/gu, ""))
    .slice(0, MOST_CHARACTERS)
    .join("");
  return kept === "" ? null : kept;
}

function objectOf(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch (error) {
    // An answer that is no JSON is judged by the library that asked for it.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/**
 * Takes the answer's `id` from the provider's own reply: the library makes one up when there is none, and refuses the
 * whole paid answer when it is not a string, so such an `id` is left out of what it reads.
 */
export function takingResponseId(road: typeof fetch, take: (id: string | null) => void): typeof fetch {
  return async (input, init) => {
    const reply = await road(input, init);
    if (reply.status !== 200) return reply;
    const body = objectOf(await reply.clone().text());
    if (!body || body.id === undefined) return reply;
    if (typeof body.id === "string") {
      take(cleanId(body.id));
      return reply;
    }
    const { id: _wrong, ...rest } = body;
    const headers = new Headers(reply.headers);
    headers.delete("content-length");
    return new Response(JSON.stringify(rest), { status: reply.status, headers });
  };
}
