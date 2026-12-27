type ByteRange = "full" | "unsatisfiable" | { start: number; end: number };

/** RFC 9110 14.1.2 for one range; a syntax this does not serve (several ranges, an inverted one) is read as no range. */
function parseRange(header: string | undefined, size: number): ByteRange {
  const parts = header ? /^bytes=(\d{0,15})-(\d{0,15})$/i.exec(header.trim()) : null;
  if (!parts || (parts[1] === "" && parts[2] === "")) return "full";
  const [, from = "", to = ""] = parts;
  if (from === "") {
    const length = Number(to);
    return length === 0 ? "unsatisfiable" : { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(from);
  if (to !== "" && Number(to) < start) return "full";
  if (start >= size) return "unsatisfiable";
  return { start, end: to === "" ? size - 1 : Math.min(Number(to), size - 1) };
}

export interface StoredBytes {
  readonly size: number;
  /** The hex digest of the whole object, answered as its ETag. */
  readonly sha256: string;
  readonly headers: Record<string, string>;
  readonly open: (range?: { start: number; end: number }) => Promise<ReadableStream<Uint8Array> | null>;
}

// RFC 9110 13.1.5 and 14.2: a range counts only on a GET, and only while If-Range names the current version (the
// ETag, never a date).
function rangeOf(request: Request, { size, sha256 }: StoredBytes): ByteRange {
  const ifRange = request.headers.get("if-range");
  if (request.method !== "GET" || (ifRange !== null && ifRange.trim() !== `"${sha256}"`)) return "full";
  return parseRange(request.headers.get("range") ?? undefined, size);
}

/**
 * 304 when the caller already holds this version, else null. Only call it once the caller may read the object; the
 * answer keeps the caching headers of the full one.
 */
export function notModified(
  ifNoneMatch: string | null | undefined,
  headers: { etag: string; "cache-control": string },
): Response | null {
  return ifNoneMatch === headers.etag ? new Response(null, { status: 304, headers }) : null;
}

/** The object whole or in the one range asked for; null when storage does not hold it. HEAD reads nothing. */
export async function rangedAnswer(request: Request, stored: StoredBytes): Promise<Response | null> {
  const held = notModified(request.headers.get("if-none-match"), {
    etag: `"${stored.sha256}"`,
    "cache-control": stored.headers["cache-control"] ?? "private, no-cache",
  });
  if (held) return held;
  const range = rangeOf(request, stored);
  if (range === "unsatisfiable")
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${stored.size}` } });
  const headers: Record<string, string> = {
    ...stored.headers,
    "accept-ranges": "bytes",
    etag: `"${stored.sha256}"`,
    "content-length": String(range === "full" ? stored.size : range.end - range.start + 1),
  };
  if (request.method === "HEAD") return new Response(null, { status: 200, headers });
  const body = await stored.open(range === "full" ? undefined : range);
  if (body === null) return null;
  if (range === "full") return new Response(body, { status: 200, headers });
  return new Response(body, {
    status: 206,
    headers: { ...headers, "content-range": `bytes ${range.start}-${range.end}/${stored.size}` },
  });
}
