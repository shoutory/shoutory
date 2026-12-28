// A feed address can carry a token in its query or before its host, so only where it points is shown.
export function withoutSecrets(address: string): string {
  const parsed = URL.parse(address);
  return parsed === null ? "" : `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}
