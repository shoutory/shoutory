import { strict as assert } from "node:assert";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { decide, PARTS, parseArgs, unfound, wanted } from "./take-visual-baselines.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("--dry inside the repository is refused", () => {
  assert.throws(
    () => parseArgs(["1", "--dry", join(HERE, "..", "e2e", "pictures")]),
    /outside the repository/,
  );
});

test("--dry outside the repository is accepted with screens", () => {
  const args = parseArgs(["1", "--screen", "api-keys", "--dry", join(tmpdir(), "looking")]);
  assert.deepEqual(args.prefixes, ["api-keys"]);
  assert.ok(args.dry?.endsWith("looking"));
});

const cases = [
  ["a picture of the part's theme", "org-members-1440-en-dark-visual-linux.png", "visual-en-dark", true],
  ["the other theme's picture", "org-members-1440-en-light-visual-linux.png", "visual-en-dark", false],
  ["a picture of the part's width", "org-members-768-ar-dark-visual-linux.png", "visual-ar-768", true],
  ["another width's picture", "org-members-390-ar-dark-visual-linux.png", "visual-ar-768", false],
  ["another language's picture", "org-members-768-en-dark-visual-linux.png", "visual-ar-768", false],
  [
    "a screen name with -ar- is still an en picture",
    "search-ar-1440-en-dark-visual-linux.png",
    "visual-en-dark",
    true,
  ],
  [
    "a screen name with -ar- does not make an en picture an ar one",
    "search-ar-1440-en-dark-visual-linux.png",
    "visual-ar-1440",
    false,
  ],
  ["a file that is not a picture", "org-members-1440-en-dark.txt", "visual-en-dark", false],
];

for (const [name, file, part, expected] of cases) {
  test(name, () => {
    assert.equal(wanted(file, part), expected);
  });
}

test("every committed picture belongs to exactly one part of the shard table", () => {
  const pictures = readdirSync(join(HERE, "..", "e2e/specs/rtl-visual.spec.ts-snapshots"));
  assert.ok(pictures.length > 0);
  const lost = pictures.filter((file) => PARTS.filter((part) => wanted(file, part)).length !== 1);
  assert.deepEqual(lost, []);
});

const AR_ONLY = [
  "loading-posts-1440-ar-light-visual-linux.png",
  "loading-posts-1440-ar-dark-visual-linux.png",
];
const unfoundCases = [
  ["a screen that exists in one language only is found", AR_ONLY, ["loading-posts"], []],
  [
    "a screen found in no language is reported",
    AR_ONLY,
    ["loading-posts", "loading-media"],
    ["loading-media"],
  ],
  ["no pictures at all is reported when no screen was named", [], [], ["every screen"]],
  ["pictures found when no screen was named", AR_ONLY, [], []],
];

for (const [name, files, prefixes, expected] of unfoundCases) {
  test(name, () => {
    assert.deepEqual(unfound(files, prefixes), expected);
  });
}

const NAV_EN = "import-done-768-en-light-visual-linux.png";
const NAV_AR = "import-done-768-ar-light-visual-linux.png";
const KEYS_EN = "api-keys-1440-en-dark-visual-linux.png";
const decideCases = [
  ["nothing changed copies nothing and blocks nothing", [], [], { copy: [], foreign: [] }],
  [
    "without --screen every changed picture is copied",
    [NAV_EN, KEYS_EN],
    [],
    { copy: [NAV_EN, KEYS_EN], foreign: [] },
  ],
  [
    "--screen copies the changed pictures of the named screens",
    [KEYS_EN],
    ["api-keys"],
    { copy: [KEYS_EN], foreign: [] },
  ],
  [
    "--screen with a changed picture of an unnamed screen copies nothing and names that screen",
    [KEYS_EN, NAV_EN, NAV_AR],
    ["api-keys"],
    { copy: [], foreign: ["import-done"] },
  ],
  [
    "a screen prefix does not cover a longer screen name",
    [NAV_EN],
    ["import"],
    { copy: [], foreign: ["import-done"] },
  ],
];

for (const [name, changed, prefixes, expected] of decideCases) {
  test(name, () => {
    assert.deepEqual(decide(changed, prefixes), expected);
  });
}
