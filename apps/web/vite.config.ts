import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { lingui } from "@lingui/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defaultClientConditions, defineConfig, type Plugin } from "vite";

type BuiltFile = { type: string; fileName: string; facadeModuleId?: string | null };
const CATALOG = /[\\/]src[\\/]messages[\\/](en|ar)\.po$/;

export function catalogAddresses(bundle: Record<string, BuiltFile>): Record<string, string> {
  return Object.fromEntries(
    Object.values(bundle).flatMap(({ fileName, facadeModuleId }) => {
      const language = CATALOG.exec(facadeModuleId ?? "")?.[1];
      return language === undefined ? [] : [[language, `/${fileName}`]];
    }),
  );
}

// The one inline script: the addresses of this build's catalogs, then the bootstrap that reads them. The dev server has
// no bundle and names none.
function inlineThemeBootstrap(): Plugin {
  const source = () => readFileSync(join(import.meta.dirname, "src/theme/bootstrap.js"), "utf8");
  return {
    name: "shoutory:theme-bootstrap",
    transformIndexHtml: {
      order: "post",
      handler: (_html, { bundle }) => {
        const catalogs = JSON.stringify(catalogAddresses(bundle ?? {}));
        const children = `window.shoutoryCatalogs=${catalogs};\n${source()}`;
        return [{ tag: "script", children, injectTo: "head-prepend" }];
      },
    },
  };
}

// A copy is written beside each text file over this size; the server picks it by Accept-Encoding. The page shell is
// left out because the server compresses it once at start.
const COPY_MIN_BYTES = 1024;
const COPY_TYPES = new Set([".js", ".css", ".html", ".svg", ".json"]);

export function writeCompressedCopies(dir: string): void {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    const file = join(entry.parentPath, entry.name);
    if (!entry.isFile() || !COPY_TYPES.has(extname(file)) || entry.name === "index.html") continue;
    const bytes = readFileSync(file);
    if (bytes.length <= COPY_MIN_BYTES) continue;
    writeFileSync(
      `${file}.br`,
      brotliCompressSync(bytes, {
        params: {
          [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
        },
      }),
    );
    writeFileSync(`${file}.gz`, gzipSync(bytes, { level: constants.Z_BEST_COMPRESSION }));
  }
}

// The scripts the page shell loads first (its script and preload links) joined into one file beside the client folder,
// so the size budget can measure a first load whose chunk names carry hashes. The file is not served.
export function writeEntryGraph(dir: string, target: string): void {
  const html = readFileSync(join(dir, "index.html"), "utf8");
  const names = new Set(
    [...html.matchAll(/(?:src|href)="\/(assets\/[^"]+\.js)"/g)].map((found) => found[1] ?? ""),
  );
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, [...names].map((name) => readFileSync(join(dir, name), "utf8")).join("\n"));
}

function precompressAssets(): Plugin {
  let outDir = "";
  return {
    name: "shoutory:precompress",
    apply: "build",
    configResolved: (config) => {
      outDir = resolve(config.root, config.build.outDir);
    },
    closeBundle: () => {
      writeEntryGraph(outDir, join(outDir, "../budget/entry-graph.js"));
      writeCompressedCopies(outDir);
    },
  };
}

// The component library has its own words in some thirty languages, and the app is written in two. The library leaves
// out a language whose file gives nothing.
const LIBRARY_WORDS =
  /[\\/](?:react-aria|react-aria-components|react-stately)[\\/]dist[\\/](?:.*[\\/])?intl[\\/](?:[^\\/]+[\\/])?([a-z]{2}-[A-Z]{2})\.mjs$/;
const WORDS_KEPT = new Set(["en-US", "ar-AE"]);

export function unusedLibraryWords(file: string): boolean {
  const language = LIBRARY_WORDS.exec(file)?.[1];
  return language !== undefined && !WORDS_KEPT.has(language);
}

function libraryWordsOfTheApp(): Plugin {
  return {
    name: "shoutory:library-words",
    apply: "build",
    load: (id) => (unusedLibraryWords(id) ? "export default undefined;" : undefined),
  };
}

const root = join(import.meta.dirname, "../..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };

export default defineConfig({
  // The About page links the source of the running version: a nightly image sets the commit it was built from.
  define: {
    "import.meta.env.SHOUTORY_VERSION": JSON.stringify(version),
    "import.meta.env.SHOUTORY_SOURCE_COMMIT": JSON.stringify(
      /^[0-9a-f]{7,40}$/.test(process.env.SHOUTORY_SOURCE_COMMIT ?? "")
        ? process.env.SHOUTORY_SOURCE_COMMIT
        : "",
    ),
  },
  // Lingui compiles the PO catalogs on import and transforms its macros itself, so react() needs no Babel step.
  // The config is found from this folder, so a build started from the repository root (the tests) finds it too.
  plugins: [
    react(),
    lingui({ macroTransform: true, cwd: import.meta.dirname }),
    tailwindcss(),
    libraryWordsOfTheApp(),
    inlineThemeBootstrap(),
    precompressAssets(),
  ],
  // Workspace packages are read from `src` through the `@shoutory/source` export condition, as in the tests.
  // `zod` resolves to a module that turns off its code generation first (see src/zod-config.ts).
  resolve: {
    conditions: [...defaultClientConditions, "@shoutory/source"],
    alias: [{ find: /^zod$/, replacement: join(import.meta.dirname, "src/zod-config.ts") }],
  },
  build: {
    // Beside the type output of tsc (dist/tsc), so neither tool empties the other's folder.
    outDir: "dist/client",
    // The polyfill would add a second inline script to the page; only the theme bootstrap may be inline.
    modulePreload: { polyfill: false },
    // The entry has its own name, so a size budget can find it however the page chunks are named.
    rolldownOptions: { output: { entryFileNames: "assets/entry-[hash].js" } },
  },
});
