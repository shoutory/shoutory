// The banned words are joined here so this file never matches its own scan.
const word = (...parts: string[]): string => parts.join("");
const FETCH = word("fe", "tch");
const MODULE = (name: string): string => `["'](?:node:)?${name}["']`;

// The node network modules are an allowlist: a value import of one is a finding unless every named binding is in this
// closed list (none of them opens a connection). A default or namespace import, a side-effect import, a re-export,
// a dynamic `import()` and a `require()` are always findings.
const NET_MODULES = "(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:/promises)?)";
const ALLOWED_BINDINGS = new Set(["createServer", "isIP", "isIPv4", "isIPv6", "BlockList", "SocketAddress"]);
const DYNAMIC_NET = new RegExp(`\\b(?:import|require)\\s*\\(\\s*["']${NET_MODULES}["']\\s*\\)`);
const SIDE_EFFECT_NET = new RegExp(`\\bimport\\s*["']${NET_MODULES}["']`);
const STATIC_NET = new RegExp(
  `\\b(?:import|export)\\b((?:(?!\\b(?:import|export)\\b)[^;"'\`])*?)\\bfrom\\s*["']${NET_MODULES}["']`,
  "g",
);

function onlyAllowedBindings(clause: string): boolean {
  const named = /^\s*\{([^}]*)\}\s*$/.exec(clause);
  if (!named) return false;
  return (named[1] ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "" && !/^type\s/.test(part))
    .every((part) => ALLOWED_BINDINGS.has((part.split(/\s+as\s+/)[0] ?? "").trim()));
}

function reachesNetworkModule(code: string): boolean {
  if (DYNAMIC_NET.test(code) || SIDE_EFFECT_NET.test(code)) return true;
  return [...code.matchAll(STATIC_NET)].some((match) => !onlyAllowedBindings(match[1] ?? ""));
}

// The global fetch by any route. A bare `fetch` is a finding unless it is a property key (after `{`, `,` or `;`, or
// after `readonly`, and followed by a colon), a member `x.fetch`, or `typeof fetch` in a type position. Tested on the
// code with literals blanked, so "sec-fetch-site" and "fetch failed" do not count and `globalThis["fetch"]` shows up
// as `globalThis[""]`.
const NAMED = `(?<![\\w$.-])(?<!typeof\\s+)`;
const BARE_FETCH = new RegExp(
  `${NAMED}(?<![{,;]\\s*|\\breadonly\\s+)${FETCH}(?![\\w$-])|${NAMED}${FETCH}(?![\\w$-])(?!\\s*\\??:(?!:))`,
);
const GLOBAL_FETCH = new RegExp(
  [
    `(?<![\\w$.])(?:globalThis|global|self|window)\\.${FETCH}\\b`,
    "\\bglobalThis\\s*\\[",
    `\\{[^{}]*\\b${FETCH}\\b[^{}]*\\}\\s*=(?!=)`,
  ].join("|"),
);

// HTTP client packages other than undici (which only the egress directory may import). One is a finding as an import
// and, in the repository's own check, as a dependency of any workspace package.
export const CLIENT_PACKAGES: readonly string[] = [
  "axios",
  "got",
  `node-${FETCH}`,
  `cross-${FETCH}`,
  "ky",
  `o${FETCH}`,
  "superagent",
  "needle",
];
const CLIENT_IMPORT = new RegExp(
  `(?:from\\s*|import\\(\\s*|require\\(\\s*|import\\s*)["'](?:${CLIENT_PACKAGES.join("|")})(?:/[^"']*)?["']`,
);

// A `/` starts a regular expression after one of these, and starts a division after a name, a number or a closer.
const BEFORE_REGEX =
  /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|typeof|case|void|delete|in|of|else|do|throw|new|yield|await))\s*$/;

interface Depth {
  value: number;
}

// Reads the source once, left to right, so a comment marker inside a string, a template or a regular expression cannot
// hide code. `code` keeps literals; `bare` blanks them too.
class Scanner {
  code = "";
  bare = "";
  at = 0;
  text: string;
  constructor(text: string) {
    this.text = text;
  }

  keep(raw: string, blank: string = raw): void {
    this.code += raw;
    this.bare += blank;
    this.at += raw.length;
  }

  drop(length: number): void {
    this.at += length;
  }

  lineComment(): void {
    const end = this.text.indexOf("\n", this.at);
    this.drop((end === -1 ? this.text.length : end) - this.at);
  }

  blockComment(): void {
    const end = this.text.indexOf("*/", this.at + 2);
    this.drop((end === -1 ? this.text.length : end + 2) - this.at);
    this.code += " ";
    this.bare += " ";
  }

  quoted(quote: string): void {
    let end = this.at + 1;
    while (end < this.text.length && this.text[end] !== quote && this.text[end] !== "\n") {
      end += this.text[end] === "\\" ? 2 : 1;
    }
    const raw = this.text.slice(this.at, end + 1);
    this.code += raw;
    this.bare += `${quote}${quote}`;
    this.at += raw.length;
  }

  regex(): void {
    let end = this.at + 1;
    for (let inClass = false; end < this.text.length && this.text[end] !== "\n"; end += 1) {
      const c = this.text[end];
      if (c === "\\") end += 1;
      else if (c === "[" || c === "]") inClass = c === "[";
      else if (c === "/" && !inClass) break;
    }
    const raw = this.text.slice(this.at, end + 1);
    this.code += raw;
    this.bare += "/ /";
    this.at += raw.length;
  }

  template(): void {
    this.keep("`");
    while (this.at < this.text.length && this.text[this.at] !== "`") this.templatePart();
    this.keep("`");
  }

  templatePart(): void {
    if (this.text.startsWith("${", this.at)) {
      this.keep("${");
      this.run(true);
      this.keep("}");
      return;
    }
    const length = this.text[this.at] === "\\" ? 2 : 1;
    this.code += this.text.slice(this.at, this.at + length);
    this.at += length;
  }

  token(c: string, depth: Depth): void {
    const pair = this.text.slice(this.at, this.at + 2);
    if (pair === "//") this.lineComment();
    else if (pair === "/*") this.blockComment();
    else if (c === '"' || c === "'") this.quoted(c);
    else if (c === "`") this.template();
    else if (c === "/" && BEFORE_REGEX.test(this.bare.slice(-24))) this.regex();
    else {
      depth.value += c === "{" ? 1 : c === "}" ? -1 : 0;
      this.keep(c);
    }
  }

  step(depth: Depth, inExpression: boolean): boolean {
    const c = this.text[this.at] ?? "";
    if (c === "}" && inExpression && depth.value === 0) return true;
    this.token(c, depth);
    return false;
  }

  run(inExpression: boolean): void {
    const depth: Depth = { value: 0 };
    while (this.at < this.text.length && !this.step(depth, inExpression));
  }
}

// The source with comments and type-only imports removed; `bare` also has its literals blanked.
export function codeOf(text: string): { readonly code: string; readonly bare: string } {
  const scanner = new Scanner(text);
  scanner.run(false);
  const types = /\b(?:import|export)\s+type\s[^;]*?from\s*["'][^"']+["']/g;
  return { code: scanner.code.replace(types, ""), bare: scanner.bare };
}

type Rule = readonly [name: string, found: (code: string, bare: string) => boolean];

const NETWORK_RULES: readonly Rule[] = [
  [`the global ${FETCH}`, (_code, bare) => BARE_FETCH.test(bare) || GLOBAL_FETCH.test(bare)],
  ["a node network module", (code) => reachesNetworkModule(code)],
  ["a dns Resolver", (code) => /new\s+(?:dns\.)?Resolver\b/.test(code)],
  [
    "an undici import",
    (code) => new RegExp(`(?:from\\s*|import\\(\\s*|require\\(\\s*)${MODULE("undici")}`).test(code),
  ],
  ["an HTTP client package", (code) => CLIENT_IMPORT.test(code)],
  ["a websocket", (code) => new RegExp(`new\\s+WebSocket\\b|from\\s*${MODULE("ws")}`).test(code)],
];

// The names of the ways the source opens a network connection by itself.
export function networkUses(text: string): string[] {
  const { code, bare } = codeOf(text);
  return NETWORK_RULES.filter(([, found]) => found(code, bare)).map(([name]) => name);
}
