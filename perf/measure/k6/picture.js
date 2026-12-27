// The files of the upload load: valid PNGs of random pixels, so no two share a digest. Stored (uncompressed) deflate
// blocks, so no compressor. One is built whole, once a run; each file changes only its last pixels and goes on from the
// checksums kept up to them, so the load generator's processor is left to the requests.

const IMAGE_SIDE = 64;
const TAIL = 12;

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let value = n;
  for (let step = 0; step < 8; step += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
const crcStep = (from, bytes) => {
  let value = from;
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 255] ^ (value >>> 8);
  return value;
};
function adlerStep([from, sum], bytes) {
  let a = from;
  let b = sum;
  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  return [a, b];
}
const be32 = (number) => [number >>> 24, (number >>> 16) & 255, (number >>> 8) & 255, number & 255];
const letters = (type) => [...type].map((letter) => letter.charCodeAt(0));
const chunk = (type, data) => {
  const body = letters(type).concat(Array.from(data));
  return [...be32(data.length), ...body, ...be32((crcStep(0xffffffff, body) ^ 0xffffffff) >>> 0)];
};

/**
 * The whole file with where its last pixels lie and the checksums up to them, in plain values: k6 keeps what virtual
 * users share as JSON. `random` fills a byte array, as `crypto.getRandomValues` does.
 */
export function pictureBase(random) {
  const row = IMAGE_SIDE * 3 + 1;
  const raw = random(new Uint8Array(row * IMAGE_SIDE));
  for (let at = 0; at < IMAGE_SIDE; at += 1) raw[at * row] = 0;
  const length = raw.length;
  const deflate = [0x78, 0x01, 1, length & 255, length >>> 8, ~length & 255, (~length >>> 8) & 255];
  const data = [...deflate, ...raw, 0, 0, 0, 0];
  const header = [...be32(IMAGE_SIDE), ...be32(IMAGE_SIDE), 8, 2, 0, 0, 0];
  const head = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", header)];
  const whole = new Uint8Array([...head, ...chunk("IDAT", data), ...chunk("IEND", [])]);

  const typeAt = head.length + 4;
  const rawAt = typeAt + 4 + deflate.length;
  const tailAt = rawAt + length - TAIL;
  const crcAt = rawAt + length + 4;
  const crcBefore = crcStep(0xffffffff, whole.subarray(typeAt, tailAt));
  const adlerBefore = adlerStep([1, 0], raw.subarray(0, length - TAIL));
  return { bytes: Array.from(whole), tailAt, crcAt, crcBefore, adlerBefore };
}

/** The result makes one file of `base` at each call, its last pixels made anew by `random`. */
export function pictureMaker({ bytes, tailAt, crcAt, crcBefore, adlerBefore }, random) {
  const whole = Uint8Array.from(bytes);
  return () => {
    const file = whole.slice();
    file.set(random(new Uint8Array(TAIL)), tailAt);
    const [a, b] = adlerStep(adlerBefore, file.subarray(tailAt, tailAt + TAIL));
    file.set(be32(((b << 16) | a) >>> 0), tailAt + TAIL);
    file.set(be32((crcStep(crcBefore, file.subarray(tailAt, crcAt)) ^ 0xffffffff) >>> 0), crcAt);
    return file.buffer;
  };
}
