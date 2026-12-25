import { describe, expect, it } from "vitest";
import { unusedLibraryWords } from "../../vite.config";

const STORE = "/repo/node_modules/.pnpm/pkg@1.0.0/node_modules";

// The component library has its own words for each language; the build keeps those of the two the app is written in.
describe("the component library's words in the build", () => {
  it.each([
    [`${STORE}/react-aria/dist/private/intl/menu/fr-FR.mjs`, true],
    [`${STORE}/react-aria-components/dist/private/intl/zh-CN.mjs`, true],
    [`${STORE}/react-stately/dist/private/intl/color/de-DE.mjs`, true],
    ["C:\\repo\\node_modules\\react-aria\\dist\\private\\intl\\grid\\ru-RU.mjs", true],
    [`${STORE}/react-aria/dist/private/intl/menu/en-US.mjs`, false],
    [`${STORE}/react-aria-components/dist/private/intl/ar-AE.mjs`, false],
    [`${STORE}/react-aria/dist/private/intl/intlStrings.mjs`, false],
    [`${STORE}/react-aria/dist/private/menu/useMenu.mjs`, false],
    ["/repo/apps/web/src/messages/fr-FR.mjs", false],
  ])("%s is left out: %s", (file, left) => {
    expect(unusedLibraryWords(file)).toBe(left);
  });
});
