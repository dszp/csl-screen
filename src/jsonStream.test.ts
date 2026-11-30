import { describe, expect, test } from 'vitest';
import { CslSnapshotError } from './errors.js';
import { CslJsonStream, STREAMED_RESULTS } from './jsonStream.js';

const limits = { maxArray: 5, maxString: 1000, maxEntrySize: 100_000, maxDepth: 8 };

/** Feed `text` cut at every position in `cuts`; return the streamed entries and the root. */
function read(text: string, cuts: number[], lim = limits) {
  const r = new CslJsonStream(lim, 0);
  const entries: unknown[] = [];
  let at = 0;
  for (const c of [...cuts, text.length]) {
    entries.push(...r.write(text.slice(at, c)).map((e) => e.value));
    at = c;
  }
  const end = r.end();
  entries.push(...end.entries.map((e) => e.value));
  return { entries, root: end.root };
}

/** Every one- and two-cut split of `text`: tokens broken at every possible place. */
function* splits(text: string): Generator<number[]> {
  yield [];
  for (let i = 1; i < text.length; i++) {
    yield [i];
    for (let j = i + 1; j < text.length; j += 3) yield [i, j];
  }
}

const tricky = {
  a: [1, -0.5, 2e10, 3.25e-3, 0, -12],
  s: 'plain',
  e: 'q"uote \\ back\\\\ é 😀 tab\t nl\n \u0001',
  t: true,
  f: false,
  n: null,
  o: { nested: { deeper: [[], {}, [null]] } },
  ['__proto__']: { x: 1 },
  dup: 1,
};

describe('CslJsonStream', () => {
  test('builds the same values as JSON.parse wherever the text is cut', () => {
    const doc = `{"head":${JSON.stringify(tricky)},"results":[${JSON.stringify(tricky)},{"k":"v"},7,"x",null],"dup":1,"dup":2}`;
    const expected = JSON.parse(doc);
    for (const cuts of splits(doc)) {
      const { entries, root } = read(doc, cuts, { ...limits, maxArray: 100 });
      expect(entries, String(cuts)).toEqual(expected.results);
      expect(JSON.stringify(entries[0]), String(cuts)).toBe(JSON.stringify(expected.results[0]));
      const { results, ...rest } = expected;
      const { results: streamed, ...rootRest } = root as Record<string, unknown>;
      expect(streamed).toBe(STREAMED_RESULTS);
      expect(JSON.stringify(rootRest), String(cuts)).toBe(JSON.stringify(rest));
      expect(Object.getPrototypeOf((rootRest.head as Record<string, unknown>))).toBe(Object.prototype);
      expect(Object.hasOwn(rootRest.head as object, '__proto__'), String(cuts)).toBe(true);
    }
  });

  test('a root without "results" comes back whole', () => {
    expect(read('[1,{"a":[2]}]', [3]).root).toEqual([1, { a: [2] }]);
    expect(read(' "x" ', [2]).root).toBe('x');
  });

  for (const bad of ['', '{', '{"a":}', '{"a":1,}', '[1 2]', '{"a":01}', '[1.]', '[-]', '[1e]', '[1.2.3]', '{"a":tru}', '{"a":"x', '{} x', '{"a":"\u0001"}', "{'a':1}", '<html>']) {
    test(`rejects ${JSON.stringify(bad)} as a parse error`, () => {
      expect(() => read(bad, [])).toThrow(CslSnapshotError);
      try {
        read(bad, []);
      } catch (e) {
        expect((e as CslSnapshotError).kind).toBe('parse');
      }
    });
  }

  test('rejects a second results array', () => {
    expect(() => read('{"results":[1],"results":[2]}', [])).toThrow(/more than one "results"/);
  });

  describe('padding guard', () => {
    const blank = { address: '', city: '', country: null };
    const real = { address: '1 Main St', city: '', country: 'RU' };

    test('an array at the limit is kept exactly, blank rows included', () => {
      const arr = [blank, real, blank, real, blank];
      expect(read(JSON.stringify({ results: [{ addresses: arr }] }), [7]).entries).toEqual([{ addresses: arr }]);
    });

    test('an array past the limit loses its blank rows, including those before the limit', () => {
      const arr = [blank, real, blank, real, blank, ...Array.from({ length: 5000 }, () => blank), real, {}];
      const { entries } = read(JSON.stringify({ results: [{ addresses: arr }] }), [40, 900]);
      expect(entries).toEqual([{ addresses: [real, real, real] }]);
    });

    test('fails when more than the limit remain after dropping blank rows, naming where', () => {
      const arr = [...Array.from({ length: 6 }, () => real), blank];
      const err = (() => {
        try {
          read(JSON.stringify({ results: [{ x: 1 }, { ids: arr }] }), []);
        } catch (e) {
          return e as CslSnapshotError;
        }
      })();
      expect(err?.kind).toBe('shape');
      expect(err?.message).toBe('results[1].ids has more than 5 non-blank elements');
    });

    test('rows with any value, nested arrays, or non-objects are never blank', () => {
      const keep = [{ a: '', b: 0 }, { a: [] }, '', null, { a: false }];
      const arr = [...keep, ...Array.from({ length: 10 }, () => ({ a: '' }))];
      expect(read(JSON.stringify({ results: [{ v: arr }] }), []).entries).toEqual([{ v: keep }]);
    });

    test('does not apply to results itself', () => {
      const results = Array.from({ length: 20 }, () => ({}));
      expect(read(JSON.stringify({ results }), []).entries).toHaveLength(20);
    });

    test('rejects an over-long string, also one split across chunks', () => {
      const doc = JSON.stringify({ results: [{ name: 'x'.repeat(1001) }] });
      for (const cuts of [[], [20], [20, 500]]) {
        expect(() => read(doc, cuts), String(cuts)).toThrow(/results\[0\] holds a (string|value) longer than 1000 characters/);
      }
      expect(read(JSON.stringify({ results: [{ name: 'x'.repeat(1000) }] }), [20]).entries).toHaveLength(1);
    });
  });

  describe('memory bounds', () => {
    const errOf = (f: () => unknown) => {
      try {
        f();
      } catch (e) {
        return e as CslSnapshotError;
      }
      throw new Error('did not throw');
    };

    test('an entry with too many keys fails, naming the entry', () => {
      const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i]));
      const err = errOf(() => read(JSON.stringify({ results: [{ ok: 1 }, wide] }), [50]));
      expect(err.kind).toBe('shape');
      expect(err.message).toBe('results[1] is larger than the 100000 allowed for one entry');
    });

    test('many arrays each under the array limit still hit the entry budget', () => {
      const many = { parts: Array.from({ length: 5 }, () => Array.from({ length: 5 }, () => 'x'.repeat(900))) };
      const entry = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}`, many]));
      expect(errOf(() => read(JSON.stringify({ results: [entry] }), [])).message).toMatch(/^results\[0\] is larger than/);
    });

    test('the budget is per entry: many entries each under it load', () => {
      const entry = { s: 'x'.repeat(900), t: 'y'.repeat(900) };
      expect(read(JSON.stringify({ results: Array.from({ length: 500 }, () => entry) }), [1000, 50_000]).entries).toHaveLength(500);
    });

    test('dropped blank rows are released from the budget', () => {
      const rows = Array.from({ length: 20_000 }, () => ({ address: '', city: '', country: '' }));
      expect(read(JSON.stringify({ results: [{ addresses: rows }] }), []).entries).toEqual([{ addresses: [] }]);
    });

    test('a large root field fails too', () => {
      const big = Array.from({ length: 5 }, () => 'x'.repeat(999));
      const root = { sources_used: Array.from({ length: 5 }, () => ({ a: big, b: big, c: big, d: big, e: big })), results: [] };
      expect(errOf(() => read(JSON.stringify(root), [])).message).toMatch(/^sources_used.* is larger than/);
    });

    test('an endless number, literal or string fails once it outgrows the longest allowed value', () => {
      for (const open of ['{"results":[{"n":1', '{"results":[{"s":"', '{"results":[{"k']) {
        const r = new CslJsonStream(limits, 0);
        r.write(open);
        const err = errOf(() => {
          for (let i = 0; i < 100; i++) r.write('1'.repeat(100));
        });
        expect(err.kind, open).toBe('shape');
        expect(err.message, open).toMatch(/holds a value longer than 1000 characters$/);
      }
    });

    test('small pieces are merged before parsing, with the same result', () => {
      const doc = JSON.stringify({ results: [{ a: 'x'.repeat(50) }, { b: [1, 2] }], total: 2 });
      const merged = new CslJsonStream(limits); // default: parse only once 64 KiB has arrived
      const early = [...doc].flatMap((c) => merged.write(c));
      expect(early).toEqual([]);
      const end = merged.end();
      expect(end.entries.map((e) => e.value)).toEqual(JSON.parse(doc).results);
    });

    test('nesting deeper than the limit fails before it allocates', () => {
      const err = errOf(() => read(`{"results":[{"a":${'['.repeat(1_000_000)}`, []));
      expect(err.kind).toBe('shape');
      expect(err.message).toMatch(/nests deeper than 8 levels$/);
      expect(read('{"results":[{"a":[[[[1]]]]}]}', []).entries).toEqual([{ a: [[[[1]]]] }]);
    });
  });
});
