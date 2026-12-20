import { strict as assert } from "node:assert";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { differingPixels } from "../../../../e2e/support/visual.ts";

const chunk = (kind, data) => {
  const body = Buffer.concat([Buffer.from(kind, "latin1"), data]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE(crc32(body));
  return Buffer.concat([size, body, sum]);
};

// An 8-bit RGB picture of one colour, with the pixels of `paint` ([x, y, [r, g, b]]) set to their own colour.
function picture(width, height, base, paint = []) {
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) rows.set(base, y * (width * 3 + 1) + 1 + x * 3);
  }
  for (const [x, y, colour] of paint) rows.set(colour, y * (width * 3 + 1) + 1 + x * 3);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(rows)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const WHITE = [255, 255, 255];
const word = Array.from({ length: 12 }, (_, x) => [x + 2, 3, [20, 20, 20]]);

const cases = [
  ["two equal pictures pass", picture(16, 8, WHITE), picture(16, 8, WHITE), 0],
  [
    "a corner pixel that differs by 1 passes",
    picture(16, 8, WHITE, [[15, 7, [204, 172, 65]]]),
    picture(16, 8, WHITE, [[15, 7, [204, 172, 66]]]),
    0,
  ],
  ["a changed text run fails", picture(16, 8, WHITE), picture(16, 8, WHITE, word), 12],
  ["pictures of different sizes fail", picture(16, 8, WHITE), picture(16, 9, WHITE), 16 * 9],
];

for (const [name, first, second, expected] of cases) {
  test(name, () => {
    assert.equal(differingPixels(first, second), expected);
  });
}
