import { CslSnapshotError } from './errors.js';

/**
 * A streaming reader for the CSL document. It is fed text a chunk at a time and hands back each element of the
 * root object's `results` array as soon as it is complete, so the whole list is never held at once: only the
 * entry being read, plus the root object's other (small) fields.
 *
 * Values are built to equal what `JSON.parse` returns for the same text, so an entry's fingerprint does not
 * depend on which reader produced it, with one deliberate difference, the padding guard below.
 *
 * Padding guard: an array other than `results` that grows past `maxArray` elements loses its blank rows (objects
 * whose every value is `""` or `null`), and from then on blank rows are dropped as they arrive. If it still holds
 * more than `maxArray` elements, the load fails. Arrays at or under the limit are kept exactly as published. The
 * list once published an entry with over a million blank addresses (79 MB of one entry); this lets it load.
 *
 * Memory bounds, whatever the shape of the input: what one entry holds may not exceed `maxEntrySize` (string
 * characters, plus `VALUE_COST` per value and key), containers may not nest deeper than `maxDepth`, and no string
 * may exceed `maxString` characters. Breaking one fails the load with a `shape` error instead of exhausting
 * memory. The root object's own fields are counted the same way, before and after `results`.
 */

/** Stands in for the streamed `results` array in `RootFields`: its elements went to the caller, not into memory. */
export const STREAMED_RESULTS: unique symbol = Symbol('streamed results');

export type RootFields = Record<string, unknown>;

export interface StreamedEntry {
  index: number;
  value: unknown;
}

export interface JsonStreamLimits {
  maxArray: number;
  maxString: number;
  maxEntrySize: number;
  maxDepth: number;
}

/** What one value, or one object key, counts toward `maxEntrySize` beyond its characters: roughly its memory in bytes. */
export const VALUE_COST = 32;

type Frame =
  | { t: 'o'; v: Record<string, unknown>; key: string | undefined; parent: Frame | undefined; label: string | number | undefined }
  | { t: 'a'; v: unknown[]; seen: number; filtering: boolean; stream: boolean; parent: Frame | undefined; label: string | number | undefined };

const enum Mode {
  Value,
  ValueOrArrayEnd,
  KeyOrObjectEnd,
  Key,
  Colon,
  After,
  Done,
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const NUMBER_CHAR = /[0-9eE.+-]/;
const NEEDS_DECODE = /[\\\u0000-\u001f]/;

/** The size a blank row's members were counted at; its values are `""` or `null`, so only its keys have length. */
function blankMembersSize(row: object): number {
  let n = 0;
  for (const k of Object.keys(row)) n += k.length + VALUE_COST;
  return n;
}

function isBlankRow(v: unknown): boolean {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false;
  for (const x of Object.values(v)) if (x !== '' && x !== null) return false;
  return true;
}

/**
 * `s` as a string that does not keep its source alive. V8 makes a slice of 13 or more characters a view into the
 * string it came from, so a name sliced from a 64 KiB chunk would pin the whole chunk for as long as the snapshot
 * lives: measured on the real list, the slim entries then held 55 MB instead of a few. Concatenating flattens into
 * a new string, and the slice of that pins only the one extra character.
 */
function ownCopy(s: string): string {
  return s.length < 13 ? s : (' ' + s).slice(1);
}

function pathOf(f: Frame | undefined): string {
  if (!f || f.label === undefined) return '';
  const parent = pathOf(f.parent);
  if (typeof f.label === 'number') return `${parent}[${f.label}]`;
  return parent ? `${parent}.${f.label}` : f.label;
}

export class CslJsonStream {
  private buf = '';
  private mode = Mode.Value;
  private stack: Frame[] = [];
  private root: unknown = undefined;
  private out: StreamedEntry[] = [];
  private resultsStreamed = false;
  private consumed = 0; // characters before `buf`, for error positions
  private held = 0; // size held since the last streamed entry (see maxEntrySize)

  private parts: string[] = [];
  private partsLength = 0;

  /** `minChunk`: characters gathered before parsing; tests lower it to exercise every split point. */
  constructor(
    private readonly limits: JsonStreamLimits,
    private readonly minChunk = 64 * 1024,
  ) {}

  /** Feed the next chunk of text. Returns the `results` entries completed by it, in order. */
  write(text: string): StreamedEntry[] {
    // Small pieces are merged before parsing. A token left incomplete at the end of a piece is scanned again
    // when the next piece arrives, so merging bounds how often a long token is re-scanned, whatever the
    // network's chunk sizes.
    this.parts.push(text);
    this.partsLength += text.length;
    if (this.partsLength < this.minChunk) return [];
    this.flush();
    this.run(false);
    // What is still in `buf` is one incomplete token: its length is bounded here, for every kind of token.
    if (this.buf.length > this.limits.maxString + 2) {
      throw new CslSnapshotError('shape', `${pathOf(this.stack[this.stack.length - 1]) || 'the document'} holds a value longer than ${this.limits.maxString} characters`);
    }
    return this.drain();
  }

  private flush(): void {
    this.buf += this.parts.join('');
    this.parts = [];
    this.partsLength = 0;
  }

  /** End of input. Returns the last entries and the root object, with `results` as `STREAMED_RESULTS` when streamed. */
  end(): { entries: StreamedEntry[]; root: unknown } {
    this.flush();
    this.run(true);
    if (this.mode !== Mode.Done) throw this.parseError('unexpected end of input', this.buf.length);
    return { entries: this.drain(), root: this.root };
  }

  private drain(): StreamedEntry[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  private parseError(what: string, at: number): CslSnapshotError {
    return new CslSnapshotError('parse', `CSL file is not valid JSON: ${what} at character ${this.consumed + at}`);
  }

  private run(final: boolean): void {
    const buf = this.buf;
    const n = buf.length;
    let pos = 0;
    // `pos` only advances past whole tokens, so an incomplete token is kept for the next chunk.
    loop: while (true) {
      while (pos < n) {
        const c = buf.charCodeAt(pos);
        if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
        else break;
      }
      if (pos >= n) break;
      const ch = buf[pos]!;
      switch (this.mode) {
        case Mode.Done:
          throw this.parseError(`unexpected ${JSON.stringify(ch)} after the document`, pos);
        case Mode.Colon:
          if (ch !== ':') throw this.parseError(`expected ':' but found ${JSON.stringify(ch)}`, pos);
          pos++;
          this.mode = Mode.Value;
          continue;
        case Mode.After: {
          const top = this.stack[this.stack.length - 1]!;
          if (ch === ',') {
            pos++;
            this.mode = top.t === 'o' ? Mode.Key : Mode.Value;
          } else if ((ch === '}' && top.t === 'o') || (ch === ']' && top.t === 'a')) {
            pos++;
            this.close();
          } else throw this.parseError(`unexpected ${JSON.stringify(ch)}`, pos);
          continue;
        }
        case Mode.Key:
        case Mode.KeyOrObjectEnd: {
          if (ch === '}' && this.mode === Mode.KeyOrObjectEnd) {
            pos++;
            this.close();
            continue;
          }
          if (ch !== '"') throw this.parseError(`expected a property name but found ${JSON.stringify(ch)}`, pos);
          const s = this.readString(buf, pos, final);
          if (s === undefined) break loop;
          (this.stack[this.stack.length - 1] as Extract<Frame, { t: 'o' }>).key = s.value;
          pos = s.next;
          this.mode = Mode.Colon;
          continue;
        }
        case Mode.Value:
        case Mode.ValueOrArrayEnd: {
          if (ch === ']' && this.mode === Mode.ValueOrArrayEnd) {
            pos++;
            this.close();
            continue;
          }
          if (ch === '{') {
            pos++;
            this.open({ t: 'o', v: {}, key: undefined, ...this.childLink() });
            this.mode = Mode.KeyOrObjectEnd;
            continue;
          }
          if (ch === '[') {
            pos++;
            this.openArray();
            this.mode = Mode.ValueOrArrayEnd;
            continue;
          }
          if (ch === '"') {
            const s = this.readString(buf, pos, final);
            if (s === undefined) break loop;
            pos = s.next;
            this.complete(s.value);
            continue;
          }
          if (ch === '-' || (ch >= '0' && ch <= '9')) {
            // The whole run of number characters must be one number. A run reaching the end of the chunk may
            // continue in the next one ("-", "3.", "2e-" are all incomplete, not malformed).
            let end = pos + 1;
            while (end < n && NUMBER_CHAR.test(buf[end]!)) end++;
            if (end >= n && !final) break loop;
            NUMBER.lastIndex = pos;
            const m = NUMBER.exec(buf);
            if (!m || m[0].length !== end - pos) throw this.parseError('malformed number', pos);
            pos = end;
            this.complete(Number(m[0]));
            continue;
          }
          for (const [word, value] of [['true', true], ['false', false], ['null', null]] as const) {
            if (ch !== word[0]) continue;
            if (n - pos < word.length && !final && word.startsWith(buf.slice(pos))) break loop;
            if (buf.startsWith(word, pos)) {
              pos += word.length;
              this.complete(value);
              continue loop;
            }
          }
          throw this.parseError(`unexpected ${JSON.stringify(ch)}`, pos);
        }
      }
    }
    this.buf = buf.slice(pos);
    this.consumed += pos;
  }

  /** A string token starting at the `"` at `pos`, or `undefined` if it ends in a later chunk. */
  private readString(buf: string, pos: number, final: boolean): { value: string; next: number } | undefined {
    let from = pos + 1;
    for (;;) {
      const q = buf.indexOf('"', from);
      if (q < 0) {
        // Not closed in this chunk; `write` bounds how long an incomplete token may grow.
        if (final) throw this.parseError('unterminated string', pos);
        return undefined;
      }
      let k = q - 1;
      while (buf.charCodeAt(k) === 0x5c) k--;
      if ((q - 1 - k) % 2 === 1) {
        from = q + 1; // an escaped quote
        continue;
      }
      if (q - pos - 1 > this.limits.maxString) {
        throw new CslSnapshotError('shape', `${pathOf(this.stack[this.stack.length - 1]) || 'a value'} holds a string longer than ${this.limits.maxString} characters`);
      }
      const raw = buf.slice(pos + 1, q);
      if (!NEEDS_DECODE.test(raw)) return { value: ownCopy(raw), next: q + 1 };
      try {
        return { value: JSON.parse(`"${raw}"`) as string, next: q + 1 };
      } catch (e) {
        throw this.parseError(`bad string (${(e as Error).message})`, pos);
      }
    }
  }

  /** Where a new container sits: its parent frame and its key or index there, for error paths. */
  private childLink(): { parent: Frame | undefined; label: string | number | undefined } {
    const parent = this.stack[this.stack.length - 1];
    if (!parent) return { parent: undefined, label: undefined };
    return { parent, label: parent.t === 'o' ? parent.key : parent.seen };
  }

  private openArray(): void {
    const link = this.childLink();
    const parent = link.parent;
    const stream = this.stack.length === 1 && parent?.t === 'o' && parent.key === 'results';
    if (stream && this.resultsStreamed) throw new CslSnapshotError('shape', 'CSL file has more than one "results" array');
    if (stream) this.resultsStreamed = true;
    this.open({ t: 'a', v: [], seen: 0, filtering: false, stream, ...link });
  }

  private open(f: Frame): void {
    if (this.stack.length >= this.limits.maxDepth) {
      throw new CslSnapshotError('shape', `${pathOf(f) || 'the document'} nests deeper than ${this.limits.maxDepth} levels`);
    }
    this.stack.push(f);
  }

  private hold(size: number, at: Frame): void {
    this.held += size;
    if (this.held > this.limits.maxEntrySize) {
      // Name the entry (results[i]) when inside one, else where the root field grew.
      const where = this.stack[2] && this.stack[1]?.t === 'a' && this.stack[1].stream ? this.stack[2] : at;
      throw new CslSnapshotError('shape', `${pathOf(where) || 'the document'} is larger than the ${this.limits.maxEntrySize} allowed for one entry`);
    }
  }

  private close(): void {
    const f = this.stack.pop()!;
    this.complete(f.t === 'a' && f.stream ? STREAMED_RESULTS : f.v);
  }

  private complete(value: unknown): void {
    const top = this.stack[this.stack.length - 1];
    if (!top) {
      this.root = value;
      this.mode = Mode.Done;
      return;
    }
    this.mode = Mode.After;
    const size = (typeof value === 'string' ? value.length : 0) + VALUE_COST;
    if (top.t === 'o') {
      const key = top.key!;
      // JSON.parse makes "__proto__" an own property; plain assignment would set the prototype instead.
      if (key === '__proto__') Object.defineProperty(top.v, key, { value, enumerable: true, writable: true, configurable: true });
      else top.v[key] = value;
      this.hold(size + key.length, top);
      return;
    }
    const index = top.seen++;
    if (top.stream) {
      this.out.push({ index, value });
      this.held = 0;
      return;
    }
    if (top.filtering && isBlankRow(value)) {
      this.held -= blankMembersSize(value as object); // dropped: release what its members were counted at
      return;
    }
    top.v.push(value);
    this.hold(size, top);
    if (top.v.length > this.limits.maxArray) {
      if (!top.filtering) {
        top.filtering = true;
        top.v = top.v.filter((x) => {
          if (!isBlankRow(x)) return true;
          this.held -= blankMembersSize(x as object) + VALUE_COST;
          return false;
        });
      }
      if (top.v.length > this.limits.maxArray) {
        throw new CslSnapshotError('shape', `${pathOf(top)} has more than ${this.limits.maxArray} non-blank elements`);
      }
    }
  }
}
