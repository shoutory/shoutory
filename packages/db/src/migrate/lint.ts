// Refuses statements that hold a long lock on a live table. A marker comment on the line before a statement
// accepts it: `-- shoutory:accepted-lock <reason>`, and the reason may not be empty. Literals, comments and
// function bodies are never inspected, so a keyword inside them does not trip a rule; the body of a DO block
// is the one body that is linted, because it runs at once like top-level SQL. A file whose first line is the baseline
// marker builds objects in an empty database and obeys no rule, except that it may not also carry the no-transaction
// marker, because it runs in one transaction. A file changes the policies of at most one table that already exists:
// each such change locks its table until the file ends, and a file that holds two can deadlock with the running app.

export const NO_TRANSACTION_MARKER = "-- shoutory:no-transaction";
const BASELINE_MARKER = "-- shoutory:baseline";

export function isBaselineFile(sql: string): boolean {
  return sql.split(/\r?\n/, 1)[0]?.trim() === BASELINE_MARKER;
}

export type LintRule =
  | "add-constraint-without-not-valid"
  | "add-column-with-constraint"
  | "add-column-volatile-default"
  | "alter-column-type"
  | "create-index-without-concurrently"
  | "drop-index-without-concurrently"
  | "reindex-without-concurrently"
  | "set-not-null"
  | "validate-with-add"
  | "no-transaction-needs-one-statement"
  | "baseline-no-transaction"
  | "accepted-lock-needs-reason"
  | "policies-of-two-tables"
  | "person-zone-in-due-time";

export interface LintFinding {
  rule: LintRule;
  statement: string;
}

interface Statement {
  text: string;
  comments: string[];
  bodies: string[];
}

const TOKEN = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$(\w*)\$[\s\S]*?\$\1\$|;/g;
const ACCEPTED = /^--\s*shoutory:accepted-lock\b(.*)$/;
const IDENT = String.raw`("(?:[^"]|"")+"|\w+)`;
const ADDED_NAME = new RegExp(`\\bADD CONSTRAINT ${IDENT}`, "gi");
const VALIDATED_NAME = new RegExp(`\\bVALIDATE CONSTRAINT ${IDENT}`, "i");
const DO_HEAD = /^DO( LANGUAGE \w+)?$/i;
const REBUILD_OPEN = /\brebuild_definer_policies\s*\(\s*$/i;
const TABLE = String.raw`((?:${IDENT}\.)?${IDENT})`;
const REBUILD = /\brebuild_definer_policies\s*\(\s*'(\w+)'/gi;
const POLICY = new RegExp(`\\b(?:CREATE|ALTER|DROP) POLICY (?:IF EXISTS )?${IDENT} ON ${TABLE}`, "gi");
// "IF NOT EXISTS" does not match: such a table may already be there and in use.
const CREATED = new RegExp(`\\bCREATE TABLE (?!IF\\b)${TABLE}`, "gi");

// A quoted name keeps its exact spelling, an unquoted one is folded to lower case, as PostgreSQL does.
const nameKey = (raw: string): string =>
  raw.startsWith('"') ? raw.slice(1, -1).replaceAll('""', '"') : raw.toLowerCase();

// Splits on ";" outside literals and keeps each statement's comments and DO bodies; single-quoted literals and
// dollar-quoted bodies are blanked and spaces collapsed, quoted identifiers stay.
function splitStatements(sql: string): Statement[] {
  const statements: Statement[] = [];
  let text = "";
  let comments: string[] = [];
  let bodies: string[] = [];
  let from = 0;
  const flush = () => {
    if (text.trim() !== "") statements.push({ text: text.replace(/\s+/g, " ").trim(), comments, bodies });
    text = "";
    comments = [];
    bodies = [];
  };
  for (const match of sql.matchAll(TOKEN)) {
    text += sql.slice(from, match.index);
    from = match.index + match[0].length;
    const [token, tag] = match;
    if (token === ";") flush();
    else if (token.startsWith("--")) comments.push(token.trim());
    else if (token.startsWith("/*")) text += " ";
    // Kept as written: a quoted name, and the one literal that names a table, the argument of the policy rebuild.
    else if (token.startsWith('"') || REBUILD_OPEN.test(text)) text += token;
    else {
      if (tag !== undefined && DO_HEAD.test(text.replace(/\s+/g, " ").trim())) {
        bodies.push(token.slice(tag.length + 2, token.length - tag.length - 2));
      }
      text += " '' ";
    }
  }
  text += sql.slice(from);
  flush();
  return statements;
}

function tableActions(text: string): string[] {
  const head = /\bALTER TABLE (IF EXISTS )?(ONLY )?\S+ /i.exec(text);
  if (!head) return [];
  const actions: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of text.slice(head.index + head[0].length)) {
    if (char === "," && depth === 0) {
      actions.push(current.trim());
      current = "";
      continue;
    }
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    current += char;
  }
  return [...actions, current.trim()];
}

const TABLE_CONSTRAINT = /^ADD (CONSTRAINT|CHECK|FOREIGN KEY|UNIQUE|PRIMARY KEY|EXCLUDE)\b/i;
const COLUMN_CONSTRAINT = /\b(REFERENCES|UNIQUE|PRIMARY KEY|CHECK)\b/i;
const DEFAULT_ENDS = /\b(NOT NULL|NULL|CONSTRAINT|CHECK|REFERENCES|UNIQUE|PRIMARY KEY|GENERATED|COLLATE)\b/i;
const FUNCTION_CALL = /\b[a-z_]\w*\s*\(/i;

// A default that calls anything but now() or current_timestamp is volatile and rewrites the table.
function hasVolatileDefault(column: string): boolean {
  const after = /\bDEFAULT\b(.*)$/i.exec(column)?.[1];
  if (after === undefined) return false;
  const expression = (after.split(DEFAULT_ENDS)[0] ?? "")
    .replace(/\bnow\s*\(\s*\)/gi, " ")
    .replace(/\bcurrent_timestamp\b(\s*\(\s*\d*\s*\))?/gi, " ");
  return FUNCTION_CALL.test(expression);
}

function actionRules(action: string): LintRule[] {
  if (TABLE_CONSTRAINT.test(action)) {
    const safe = /\bNOT VALID\b/i.test(action) || /\bUSING INDEX\b/i.test(action);
    return safe ? [] : ["add-constraint-without-not-valid"];
  }
  if (/^ADD\b/i.test(action)) {
    const rules: LintRule[] = [];
    if (COLUMN_CONSTRAINT.test(action)) rules.push("add-column-with-constraint");
    if (hasVolatileDefault(action)) rules.push("add-column-volatile-default");
    return rules;
  }
  return /^ALTER (COLUMN )?\S+ (SET DATA )?TYPE\b/i.test(action) ? ["alter-column-type"] : [];
}

const RULES: [LintRule, (text: string, added: Set<string>) => boolean][] = [
  [
    "create-index-without-concurrently",
    (text) => /\bCREATE (UNIQUE )?INDEX\b(?! CONCURRENTLY\b)/i.test(text),
  ],
  ["drop-index-without-concurrently", (text) => /\bDROP INDEX\b(?! CONCURRENTLY\b)/i.test(text)],
  ["reindex-without-concurrently", (text) => /\bREINDEX\b(?!.*\bCONCURRENTLY\b)/i.test(text)],
  ["set-not-null", (text) => /\bALTER COLUMN \S+ SET NOT NULL\b/i.test(text)],
  [
    "validate-with-add",
    (text, added) => {
      const name = VALIDATED_NAME.exec(text)?.[1];
      return name !== undefined && added.has(nameKey(name));
    },
  ],
];

function lintStatement(statement: Statement, added: Set<string>): LintFinding[] {
  const reasons = statement.comments.map((comment) => ACCEPTED.exec(comment)?.[1]?.trim());
  const finding = (rule: LintRule): LintFinding => ({ rule, statement: statement.text.slice(0, 80) });
  const findings = reasons.includes("") ? [finding("accepted-lock-needs-reason")] : [];
  if (reasons.some((reason) => reason)) return findings;
  const tripped = new Set<LintRule>([
    ...tableActions(statement.text).flatMap(actionRules),
    ...RULES.filter(([, applies]) => applies(statement.text, added)).map(([rule]) => rule),
  ]);
  return [
    ...findings,
    ...[...tripped].map(finding),
    ...statement.bodies.flatMap((body) => lintStatements(splitStatements(body))),
  ];
}

function lintStatements(statements: Statement[]): LintFinding[] {
  const added = new Set(
    statements.flatMap(({ text }) => [...text.matchAll(ADDED_NAME)].map((match) => nameKey(match[1] ?? ""))),
  );
  return statements.flatMap((statement) => lintStatement(statement, added));
}

const withBodies = (statements: Statement[]): Statement[] =>
  statements.flatMap((statement) => [
    statement,
    ...statement.bodies.flatMap((body) => withBodies(splitStatements(body))),
  ]);

// A table written without a schema is one of the application's.
const tableKey = (raw: string): string => {
  const parts = raw.match(/"(?:[^"]|"")+"|\w+/g)?.map(nameKey) ?? [];
  return parts.length === 1 ? `app.${parts[0]}` : parts.join(".");
};

function policyFindings(statements: Statement[]): LintFinding[] {
  const all = withBodies(statements);
  const created = new Set(
    all.flatMap(({ text }) => [...text.matchAll(CREATED)].map((match) => tableKey(match[1] ?? ""))),
  );
  const changed = all
    .filter(({ comments }) => !comments.some((comment) => ACCEPTED.exec(comment)?.[1]?.trim()))
    .flatMap(({ text }) => [
      ...[...text.matchAll(REBUILD)].map((match) => tableKey(match[1] ?? "")),
      ...[...text.matchAll(POLICY)].map((match) => tableKey(match[2] ?? "")),
    ]);
  const live = [...new Set(changed)].filter((table) => !created.has(table));
  return live.length > 1 ? [{ rule: "policies-of-two-tables", statement: live.join(", ") }] : [];
}

// A literal zone is blanked to '' by the split, so what follows AT TIME ZONE otherwise is a zone a row or a person named.
const NAMED_ZONE = /\bAT TIME ZONE (?! *'')/i;
const DUE_WRITE = /\b(local_due|due_at|post_schedule|post_schedule_apply|reschedule_target)\b/i;

// A function body is never inspected for locks, but this rule is about what it writes: the app names the local time of
// a due instant (app.local_at), so SQL that writes one converts no person's zone itself.
function zoneFindings(sql: string): LintFinding[] {
  return [...sql.matchAll(TOKEN)]
    .filter(([token, tag]) => tag !== undefined && token.startsWith("$"))
    .flatMap(([token, tag]) => splitStatements(token.slice((tag ?? "").length + 2, -(tag ?? "").length - 2)))
    .filter(({ text }) => NAMED_ZONE.test(text) && DUE_WRITE.test(text))
    .map(({ text }) => ({ rule: "person-zone-in-due-time", statement: text.slice(0, 80) }));
}

const CONCURRENT_INDEX = new RegExp(
  `^CREATE (?:UNIQUE )?INDEX CONCURRENTLY (?:IF NOT EXISTS )?${IDENT} ON (?:ONLY )?((?:${IDENT}\\.)?${IDENT})`,
  "i",
);

/** The index a concurrent build makes and its table, as PostgreSQL stores the name and as the file names the table. */
export function concurrentIndex(sql: string): { index: string; table: string } | undefined {
  for (const { text } of splitStatements(sql)) {
    const found = CONCURRENT_INDEX.exec(text);
    if (found?.[1] && found[2]) return { index: nameKey(found[1]), table: found[2] };
  }
  return undefined;
}

export function lintMigration(sql: string): LintFinding[] {
  if (isBaselineFile(sql)) {
    const conflict = sql.split(/\r?\n/).some((line) => line.trim() === NO_TRANSACTION_MARKER);
    return conflict ? [{ rule: "baseline-no-transaction", statement: NO_TRANSACTION_MARKER }] : [];
  }
  const statements = splitStatements(sql);
  const marked = sql.split(/\r?\n/, 1)[0]?.trim() === NO_TRANSACTION_MARKER;
  const single: LintFinding[] =
    marked && statements.length !== 1
      ? [{ rule: "no-transaction-needs-one-statement", statement: `${statements.length} statements` }]
      : [];
  return [...single, ...lintStatements(statements), ...policyFindings(statements), ...zoneFindings(sql)];
}
