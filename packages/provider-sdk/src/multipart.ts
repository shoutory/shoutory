/** One part of a form: a field, or a file when it has a file name. */
export interface FormPart {
  readonly name: string;
  readonly body: string | Uint8Array;
  readonly filename?: string;
  readonly type?: string;
}

export interface FormBody {
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

// multipart/form-data (RFC 7578) as bytes, because the transport takes no `FormData`. A name, a file name and a type
// stand in a part's header, so they come from the adapter; a body never does.
export function multipartOf(parts: readonly FormPart[]): FormBody {
  const boundary = `shoutory-${globalThis.crypto.randomUUID()}`;
  const chunks = parts.flatMap((part) => {
    const filename = part.filename === undefined ? "" : `; filename="${part.filename}"`;
    const type = part.type === undefined ? "" : `Content-Type: ${part.type}\r\n`;
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"${filename}\r\n${type}\r\n`;
    return [Buffer.from(head), Buffer.from(part.body), Buffer.from("\r\n")];
  });
  return {
    bytes: Buffer.concat([...chunks, Buffer.from(`--${boundary}--\r\n`)]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}
