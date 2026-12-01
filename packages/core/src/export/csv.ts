import { type Cells, COLUMNS } from "../import/csv.js";

const BOM = String.fromCodePoint(0xfeff);
// A spreadsheet reads a cell that starts with one of these as a formula.
const FORMULA_START = /^[=+\-@\t\r]/;
const NEEDS_QUOTES = /[",\r\n]/;

function cellOf(value: string): string {
  const safe = FORMULA_START.test(value) ? `'${value}` : value;
  return NEEDS_QUOTES.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** UTF-8 with a byte order mark and CRLF line ends, as a spreadsheet opens it; formula starts are neutralised. */
export function writeCsv(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const lines = [header, ...rows].map((line) => line.map(cellOf).join(","));
  return `${BOM}${lines.join("\r\n")}\r\n`;
}

const EXAMPLE: Cells = {
  channels: "00000000-0000-7000-8000-000000000000",
  local_date: "2030-01-31",
  local_time: "09:30",
  text: "Hello from my first imported post",
  time_zone: "",
  fold: "",
  media_ids: "",
  labels: "",
  campaign: "",
};

export function templateCsv(): string {
  return writeCsv(COLUMNS, [COLUMNS.map((name) => EXAMPLE[name])]);
}

export interface FailedRow {
  cells: Cells;
  reasons: readonly string[];
}

export function errorsCsv(rows: readonly FailedRow[]): string {
  return writeCsv(
    [...COLUMNS, "errors"],
    rows.map((row) => [...COLUMNS.map((name) => row.cells[name]), row.reasons.join(";")]),
  );
}
