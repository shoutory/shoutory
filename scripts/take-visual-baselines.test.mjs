import { strict as assert } from "node:assert";
import { test } from "node:test";
import { unfound, wanted } from "./take-visual-baselines.mjs";

const cases = [
  ["en picture in the en artifact", "org-members-1440-en-dark-visual-linux.png", "en", [], true],
  ["ar picture in the en artifact", "org-members-1440-ar-dark-visual-linux.png", "en", [], false],
  ["en picture in the ar artifact", "org-members-1440-en-dark-visual-linux.png", "ar", [], false],
  [
    "a screen name with -ar- in the en artifact is still an en picture",
    "search-ar-1440-en-dark-visual-linux.png",
    "en",
    [],
    true,
  ],
  [
    "a screen name with -ar- in the ar artifact is not taken as ar when it is en",
    "search-ar-1440-en-dark-visual-linux.png",
    "ar",
    [],
    false,
  ],
  ["a screen prefix that matches", "org-members-1440-ar-dark-visual-linux.png", "ar", ["org-members"], true],
  [
    "a screen prefix that does not match",
    "about-1440-ar-dark-visual-linux.png",
    "ar",
    ["org-members"],
    false,
  ],
  [
    "a prefix does not take a longer screen name",
    "org-members-settings-1440-ar-dark-visual-linux.png",
    "ar",
    ["org-members"],
    false,
  ],
  ["a file that is not a picture", "org-members-1440-en-dark.txt", "en", [], false],
];

for (const [name, file, locale, prefixes, expected] of cases) {
  test(name, () => {
    assert.equal(wanted(file, locale, prefixes), expected);
  });
}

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
