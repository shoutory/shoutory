import { describe, expect, it } from "vitest";
import { IMPORT_LIMITS } from "./columns.js";
import { parseImportFile } from "./csv.js";

const bytes = (text: string) => new TextEncoder().encode(text);
const HEADER = "channels,local_date,local_time,text";
const file = (...lines: string[]) => bytes(`${[HEADER, ...lines].join("\n")}\n`);

function textsOf(input: Uint8Array): string[] {
  const parsed = parseImportFile(input);
  if (!parsed.ok) throw new Error(`refused: ${parsed.reason}`);
  return parsed.rows.map((row) => row.cells.text);
}

describe("parseImportFile cells", () => {
  const ROUND_TRIPS: [string, string, string][] = [
    ["Arabic", "مرحبا بالعالم", "مرحبا بالعالم"],
    ["a Persian ZWNJ", "می‌خواهم", "می‌خواهم"],
    ["a ZWJ emoji", "👨‍👩‍👧", "👨‍👩‍👧"],
    ["a quoted comma", '"a, b"', "a, b"],
    ["a doubled quote", '"say ""hi"""', 'say "hi"'],
    ["a quoted CRLF", '"one\r\ntwo"', "one\r\ntwo"],
    ["a quoted LF", '"one\ntwo"', "one\ntwo"],
    ["a neutralised formula", "'=SUM(A1)", "=SUM(A1)"],
    ["a neutralised plus", "'+1 offer", "+1 offer"],
    ["a plain leading quote mark", "'hello", "'hello"],
  ];
  it.each(ROUND_TRIPS)("round-trips %s", (_what, cell, expected) => {
    expect(textsOf(file(`id,2030-01-01,09:00,${cell}`))).toEqual([expected]);
  });

  it("keeps the row number of the file, counting the first data row as 1", () => {
    const parsed = parseImportFile(file("a,2030-01-01,09:00,x", "b,2030-01-02,09:00,y"));
    expect(parsed.ok && parsed.rows.map((row) => row.rowNo)).toEqual([1, 2]);
  });

  it("skips blank lines and rows whose cells are all empty", () => {
    expect(textsOf(bytes(`${HEADER}\n\n,,,\na,2030-01-01,09:00,x\n\n`))).toEqual(["x"]);
  });

  it("does not cut a file whose quoted cells span lines", () => {
    const lines = Array.from({ length: 150 }, (_, i) => `a,2030-01-01,09:00,"l1\nl2 ${i}"`);
    expect(textsOf(file(...lines))).toHaveLength(150);
  });
});

describe("parseImportFile refusals", () => {
  const BAD: [string, string][] = [
    ["a stray quote", 'a,2030-01-01,09:00,x"y'],
    ["a closing quote", 'a,2030-01-01,09:00,"x"y'],
    ["a short row", "a,2030-01-01,09:00"],
    ["a long row", "a,2030-01-01,09:00,x,extra"],
    ["an over-size record", `a,2030-01-01,09:00,${"x".repeat(IMPORT_LIMITS.recordChars + 1)}`],
  ];
  it.each(BAD)("refuses %s as a malformed file", (_what, line) => {
    expect(parseImportFile(file(line))).toMatchObject({ ok: false, reason: "malformed_csv" });
  });

  it.each([
    ["only a header", `${HEADER}\n`],
    ["a header and blank rows", `${HEADER}\n\n,,,\n  ,  ,,\n`],
  ])("refuses a file with %s as no_rows", (_what, text) => {
    expect(parseImportFile(bytes(text))).toMatchObject({ ok: false, reason: "no_rows" });
  });

  it("refuses a row whose stored form would exceed the row bound as record_too_large", () => {
    const heavy = "\u0001".repeat(IMPORT_LIMITS.recordChars - 40);
    expect(parseImportFile(file(`a,2030-01-01,09:00,${heavy}`))).toMatchObject({
      ok: false,
      reason: "record_too_large",
    });
    expect(parseImportFile(file(`a,2030-01-01,09:00,${"x".repeat(1000)}`))).toMatchObject({ ok: true });
  });

  it("accepts a file of 500 rows and refuses the 501st, however bad a later row is", () => {
    expect(IMPORT_LIMITS.rows).toBe(500);
    const rows = Array.from({ length: 501 }, () => "a,2030-01-01,09:00,x");
    expect(parseImportFile(file(...rows, 'bad,"'))).toMatchObject({
      ok: false,
      reason: "file_too_many_rows",
    });
    expect(parseImportFile(file(...rows.slice(1)))).toMatchObject({ ok: true });
  });
});

describe("parseImportFile columns", () => {
  it("needs only the channels column; every other column is optional", () => {
    const parsed = parseImportFile(bytes("channels,text\nid,hello\n"));
    expect(parsed.ok && parsed.rows[0]?.cells).toMatchObject({
      channels: "id",
      text: "hello",
      local_date: "",
    });
    expect(parseImportFile(bytes("text\nhello\n"))).toMatchObject({
      ok: false,
      reason: "missing_column",
      columns: ["channels"],
    });
  });

  it("reads the new columns and the setting columns into the cells", () => {
    const header = "channels,link,title,alt_text,first_comment,media_urls,setting.visibility";
    const parsed = parseImportFile(bytes(`${header}\nid,https://a.test,T,A,F,https://m.test/1.png,public\n`));
    expect(parsed.ok && parsed.rows[0]?.cells).toMatchObject({
      link: "https://a.test",
      title: "T",
      alt_text: "A",
      first_comment: "F",
      media_urls: "https://m.test/1.png",
      "setting.visibility": "public",
    });
  });

  it.each([
    ["a setting key with a dash", "channels,setting.a-b"],
    ["an empty setting key", "channels,setting."],
    ["a column that is not known", "channels,board"],
  ])("refuses %s as an unknown column", (_what, header) => {
    expect(parseImportFile(bytes(`${header}\nid,x\n`))).toMatchObject({
      ok: false,
      reason: "unknown_column",
    });
  });
});

describe("parseImportFile delimiter", () => {
  const SAME = [
    ["a comma", ","],
    ["a semicolon", ";"],
    ["a tab", "\t"],
  ] as const;
  it.each(SAME)("detects %s from the header", (_what, d) => {
    const text = `channels${d}local_date${d}local_time${d}text\nid${d}2030-01-01${d}09:00${d}hello\n`;
    expect(textsOf(bytes(text))).toEqual(["hello"]);
  });

  it("lets the delimiter that splits out the most known names win", () => {
    const parsed = parseImportFile(bytes("channels,local_date;local_time;text\nid,2030-01-01;09:00;x\n"));
    expect(parsed).toMatchObject({ ok: false, reason: "unknown_column", columns: ["channels,local_date"] });
  });

  it("takes the comma on a tie", () => {
    const parsed = parseImportFile(bytes("channels,x;local_date\nid,y;z\n"));
    expect(parsed).toMatchObject({ ok: false, reason: "unknown_column", columns: ["x;local_date"] });
  });

  it("refuses a header with no known column on any delimiter", () => {
    expect(parseImportFile(bytes("name,when\nx,y\n"))).toMatchObject({
      ok: false,
      reason: "no_known_column",
    });
  });

  it("reads a header whose names are all quoted, with a quoted name that holds the delimiter", () => {
    expect(
      textsOf(bytes('"channels","local_date","local_time","text"\nid,2030-01-01,09:00,hello\n')),
    ).toEqual(["hello"]);
    expect(parseImportFile(bytes('"channels,local_date","local_time","text"\nid,09:00,x\n'))).toMatchObject({
      ok: false,
      reason: "unknown_column",
      columns: ["channels,local_date"],
    });
  });

  it("ignores the error column of an error file and keeps it out of the cells", () => {
    const parsed = parseImportFile(bytes(`${HEADER},errors\nid,2030-01-01,09:00,x,in_the_past\n`));
    expect(parsed.ok && Object.keys(parsed.rows[0]?.cells ?? {})).not.toContain("errors");
  });

  it("strips a leading byte order mark", () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...file("id,2030-01-01,09:00,x")]);
    expect(textsOf(withBom)).toEqual(["x"]);
  });
});
