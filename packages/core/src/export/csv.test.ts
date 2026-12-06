import { describe, expect, it } from "vitest";
import { parseImportFile } from "../import/csv.js";
import { csvHead, csvRows, errorsCsv, templateCsv, writeCsv } from "./csv.js";

const BOM = String.fromCodePoint(0xfeff);
const textOf = (csv: string) => new TextEncoder().encode(csv);

describe("writeCsv", () => {
  const DANGEROUS: [string, string, string][] = [
    ["an equals sign", "=1+1", "'=1+1"],
    ["a plus", "+1", "'+1"],
    ["a minus", "-1", "'-1"],
    ["an at sign", "@SUM(A1)", "'@SUM(A1)"],
    ["a tab", "\tx", "'\tx"],
    ["a carriage return", "\rx", '"\'\rx"'],
  ];
  it.each(DANGEROUS)("neutralises a cell that starts with %s", (_what, cell, written) => {
    expect(writeCsv(["a"], [[cell]])).toBe(`${BOM}a\r\n${written}\r\n`);
  });

  it("starts with a byte order mark and uses CRLF line ends", () => {
    expect(writeCsv(["a", "b"], [["1", "2"]])).toBe(`${BOM}a,b\r\n1,2\r\n`);
  });

  it("a file built in parts, with the header once, is the file built whole", () => {
    const parts = csvHead(["a"]) + csvRows([["=1"], ["2"]]) + csvRows([["3"]]);
    expect(parts).toBe(writeCsv(["a"], [["=1"], ["2"], ["3"]]));
  });

  it("quotes a cell holding a comma, a quote or a line break", () => {
    expect(writeCsv(["a"], [['x, "y"'], ["l1\nl2"]])).toBe(`${BOM}a\r\n"x, ""y"""\r\n"l1\nl2"\r\n`);
  });

  it("round-trips Arabic and quoted commas through the importer, undoing the neutralising prefix", () => {
    const rows = [
      ["id", "2030-01-01", "09:00", 'مرحبا, "عالم"'],
      ["id", "2030-01-02", "10:00", "=cmd"],
    ];
    const parsed = parseImportFile(textOf(writeCsv(["channels", "local_date", "local_time", "text"], rows)));
    expect(parsed.ok && parsed.rows.map((r) => r.cells.text)).toEqual(['مرحبا, "عالم"', "=cmd"]);
  });
});

describe("templateCsv", () => {
  it("holds the header and one example row, and the importer takes it", () => {
    const lines = templateCsv().slice(BOM.length).trimEnd().split("\r\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe("channels,local_date,local_time,text,time_zone,fold,media_ids,labels,campaign");
    expect(parseImportFile(textOf(templateCsv()))).toMatchObject({ ok: true });
  });
});

describe("errorsCsv", () => {
  it("lists the cells of a failed row with its reasons, the date in ISO form and the zone in its own column", () => {
    const csv = errorsCsv([
      {
        cells: {
          channels: "c1",
          local_date: "2030-01-01",
          local_time: "09:00",
          text: "x",
          time_zone: "UTC",
          fold: "",
          media_ids: "",
          labels: "",
          campaign: "",
        },
        reasons: ["bad_zone", "unknown_label"],
      },
    ]);
    const lines = csv.slice(BOM.length).trimEnd().split("\r\n");
    expect(lines[0]).toBe(
      "channels,local_date,local_time,text,time_zone,fold,media_ids,labels,campaign,errors",
    );
    expect(lines[1]).toBe("c1,2030-01-01,09:00,x,UTC,,,,,bad_zone;unknown_label");
  });
});
