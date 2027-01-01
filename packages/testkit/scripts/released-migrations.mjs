// The migration files of published releases never change. Each release adds one line: its version, its last file and
// the SHA-256 over the lines "<name> <SHA-256 of the file>" of every file up to that one, in name order.
import { createHash } from "node:crypto";

export const RELEASES = [
  {
    version: "0.7.0",
    last: "0017",
    sha256: "9bf9ce01b43b2d8ab5f210ecca57f286aa13e4ad33cbc504ae2737ca11cec91d",
  },
];

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** `files` are the migration folder's, as `{ name, bytes }`. */
export function releasedProblems(releases, files) {
  const sorted = [...files].sort((a, b) => a.name.localeCompare(b.name));
  return releases.flatMap(({ version, last, sha256: expected }) => {
    const listed = sorted.filter(({ name }) => name.slice(0, 4) <= last);
    const found = sha256(listed.map(({ name, bytes }) => `${name} ${sha256(bytes)}\n`).join(""));
    if (found === expected) return [];
    return [
      `a migration file of release ${version} (up to ${last}) was changed, renamed or removed; ` +
        "released files are frozen and every change is a new file",
    ];
  });
}
