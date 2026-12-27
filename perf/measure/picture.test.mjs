import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, inflateSync } from "node:zlib";
import { pictureBase, pictureMaker } from "./k6/picture.js";

/** The chunks of a PNG, each with whether its checksum holds. */
function chunksOf(file) {
  const chunks = [];
  for (let at = 8; at < file.length; ) {
    const end = at + 8 + file.readUInt32BE(at);
    const holds = crc32(file.subarray(at + 4, end)) === file.readUInt32BE(end);
    chunks.push({ type: file.toString("latin1", at + 4, at + 8), data: file.subarray(at + 8, end), holds });
    at = end + 4;
  }
  return chunks;
}

function assertWhole(file) {
  const chunks = chunksOf(file);
  assert.deepEqual(
    chunks.map(({ type, holds }) => [type, holds]),
    [
      ["IHDR", true],
      ["IDAT", true],
      ["IEND", true],
    ],
  );
  assert.equal(inflateSync(chunks[1].data).length, (64 * 3 + 1) * 64);
}

test("every picture is a whole PNG of its own, though only its last bytes are made anew", () => {
  let next = 0;
  const random = (bytes) => bytes.fill(next++);
  const make = pictureMaker(pictureBase(random), random);
  const [first, second] = [Buffer.from(make()), Buffer.from(make())];
  assertWhole(first);
  assertWhole(second);
  assert.notDeepEqual(first, second);
  assert.equal(first.length, second.length);
});

// Each virtual user has a maker of its own over the one base of the run, which reaches it as a copy.
test("two makers over the same base give two different valid files", () => {
  let next = 0;
  const random = (bytes) => bytes.fill(next++);
  const shared = JSON.stringify(pictureBase(random));
  const [first, second] = [1, 2].map(() => Buffer.from(pictureMaker(JSON.parse(shared), random)()));
  assertWhole(first);
  assertWhole(second);
  assert.notDeepEqual(first, second);
});
