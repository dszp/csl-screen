import { describe, expect, test } from 'vitest';
import { sha256Hex } from './canonical.js';
import { Sha256 } from './sha256.js';

/** Deterministic bytes, so a failure reproduces. */
function bytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

describe('Sha256', () => {
  // Lengths around the 55/56/64-byte padding boundaries, plus multi-block inputs.
  for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 128, 1000, 70_001]) {
    test(`matches Web Crypto for ${n} bytes, fed whole and in uneven pieces`, async () => {
      const data = bytes(n, n + 7);
      const expected = await sha256Hex(data);
      expect(new Sha256().update(data).hex()).toBe(expected);
      const pieces = new Sha256();
      for (let i = 0, step = 1; i < n; i += step, step = (step * 7 + 3) % 97 || 1) pieces.update(data.subarray(i, i + step));
      expect(pieces.hex()).toBe(expected);
    });
  }

  test('refuses to be reused after the digest', () => {
    const h = new Sha256();
    h.hex();
    expect(() => h.update(new Uint8Array(1))).toThrow();
    expect(() => h.hex()).toThrow();
  });
});
