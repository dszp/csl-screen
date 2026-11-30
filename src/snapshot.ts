import { canonicalJson, sha256Hex } from './canonical.js';
import { CslSnapshotError } from './errors.js';
import { CslJsonStream, STREAMED_RESULTS } from './jsonStream.js';
import { Sha256 } from './sha256.js';

export { CslSnapshotError };

export interface SnapshotIdentity {
  searchPerformedAt: string;
  sources: { source: string; sourceLastUpdated: string | null; lastImported: string | null }[];
  entryCount: number;
  /** Entries per CSL `source` (list name), keys sorted. Feeds the next run's `previousEntriesBySource`. */
  entriesBySource: Record<string, number>;
  /** SHA-256 of the downloaded bytes. Changes on every republish, even when no entry changed. */
  sha256: string;
  /** Hash of the entries alone (see `contentHashOf`). Unchanged by `search_performed_at` and per-list `last_imported`. */
  contentSha256: string;
}

export interface SlimEntry {
  /** `${source}|${id}`. The CSL `id` alone is not unique: an entry on two lists shares it. */
  key: string;
  id: string;
  name: string;
  altNames: string[];
  source: string;
  type: string | null;
  countries: string[];
  programs: string[];
  sourceListUrl: string | null;
  /** SHA-256 of the canonical JSON of the whole raw entry; changes when any field changes. */
  fingerprint: string;
}

export interface Snapshot {
  identity: SnapshotIdentity;
  entries: SlimEntry[];
}

export interface LoadSnapshotOptions {
  /** Entry count of the snapshot being replaced; enables the sharp-drop check. */
  previousEntryCount?: number;
  /** Largest tolerated fractional shrink against previousEntryCount. Default 0.1. */
  maxDropRatio?: number;
  /**
   * `entriesBySource` of the snapshot being replaced; enables the source-drop check. A source in this map that is
   * missing from the new file, or has fewer than half its previous entries, fails the load. Catches the loss of
   * one small list, which the whole-file sharp-drop check cannot see.
   */
  previousEntriesBySource?: Record<string, number>;
  /**
   * Called with each raw entry, in file order, as soon as it is read and checked, with its entry key. The entry
   * is the value the fingerprint was computed over (after the padding guard, see `MAX_ENTRY_ARRAY`). Lets a
   * caller keep raw entries (for detail lookups) without the library holding them all. Awaited before reading on.
   *
   * Entries are provisional until `loadSnapshot` resolves: the whole-file checks (total, sharp-drop, source-drop,
   * a malformed later entry) run after entries have been handed out. Buffer them and publish only after it
   * resolves; if it rejects, discard what was received.
   */
  onEntry?: (entry: Record<string, unknown>, key: string) => void | Promise<void>;
}

/** A whole file, or a stream of its bytes (a `fetch` response body, a file stream). */
export type SnapshotSource = Uint8Array | ArrayBuffer | string | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

/**
 * Largest array inside an entry kept as published. A longer array loses its blank rows (objects whose every value
 * is `""` or `null`); if it is still longer, the load fails. The largest real array measured was 137 elements.
 */
export const MAX_ENTRY_ARRAY = 1000;
/** Longest string accepted anywhere in the file. The longest real entry measured was about 20,000 characters. */
export const MAX_STRING_CHARS = 1_000_000;
/**
 * Most one entry may hold: string characters plus 32 for every value and key, roughly its memory in bytes. The
 * largest real entry measured about 38,000 (November 2026). Bounds memory whatever shape a malformed entry takes.
 */
export const MAX_ENTRY_SIZE = 2_000_000;
/** Deepest nesting accepted. Real entries nest 4 levels below the root (results, entry, addresses, address). */
export const MAX_DEPTH = 32;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const MIN_SOURCE_RATIO = 0.5;

/** Null or absent is an empty list; anything else must be an array of strings, so a format change fails loudly. */
function strings(v: unknown, where: string): string[] {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
    throw new CslSnapshotError('shape', `${where} must be an array of strings, null or absent`);
  }
  return v;
}

/**
 * SHA-256 hex over the lines `${key}\t${fingerprint}\n`, sorted by key in byte order (plain `<` on strings, not
 * `localeCompare`, so the result does not depend on the runtime's locale), concatenated. Entry order in the file
 * does not matter; any change to an entry's fingerprint, or to the set of keys, does.
 */
export async function contentHashOf(entries: readonly { key: string; fingerprint: string }[]): Promise<string> {
  const sorted = [...entries].sort((x, y) => (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return sha256Hex(sorted.map((e) => `${e.key}\t${e.fingerprint}\n`).join(''));
}

async function* chunksOf(input: SnapshotSource): AsyncGenerator<Uint8Array> {
  if (typeof input === 'string') yield new TextEncoder().encode(input);
  else if (input instanceof Uint8Array) yield input;
  else if (input instanceof ArrayBuffer) yield new Uint8Array(input);
  else if ('getReader' in input) {
    const reader = input.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        yield value;
      }
    } finally {
      reader.releaseLock();
    }
  } else yield* input;
}

/**
 * Read a CSL file into a slim snapshot. The file is read as a stream whatever the input: one entry at a time is
 * held as a raw object, so memory is the slim entries plus one raw entry, not the whole document.
 */
export async function loadSnapshot(input: SnapshotSource, opts: LoadSnapshotOptions = {}): Promise<Snapshot> {
  const maxDrop = opts.maxDropRatio ?? 0.1;
  // NaN or a ratio of 1 or more would silently disable the check.
  if (!(typeof maxDrop === 'number' && maxDrop >= 0 && maxDrop < 1)) {
    throw new TypeError(`maxDropRatio must be a number in [0, 1), got ${String(maxDrop)}`);
  }
  for (const [source, before] of Object.entries(opts.previousEntriesBySource ?? {})) {
    if (typeof before !== 'number' || !Number.isFinite(before) || before < 0) {
      throw new TypeError(`previousEntriesBySource["${source}"] must be a non-negative number, got ${JSON.stringify(before)}`);
    }
  }

  const hash = new Sha256();
  const decoder = new TextDecoder();
  const reader = new CslJsonStream({ maxArray: MAX_ENTRY_ARRAY, maxString: MAX_STRING_CHARS, maxEntrySize: MAX_ENTRY_SIZE, maxDepth: MAX_DEPTH });
  const entries: SlimEntry[] = [];
  const seenKeys = new Set<string>();

  const take = async (batch: { index: number; value: unknown }[]) => {
    for (const { index: i, value: r } of batch) {
      if (!isObj(r) || typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.source !== 'string') {
        throw new CslSnapshotError('shape', `results[${i}] lacks a string id, name or source`);
      }
      const countries = new Set<string>();
      const addCountry = (c: unknown) => {
        if (typeof c === 'string' && c) countries.add(c.toUpperCase());
      };
      addCountry(r.country);
      if (Array.isArray(r.addresses)) for (const a of r.addresses) if (isObj(a)) addCountry(a.country);
      const key = `${r.source}|${r.id}`;
      if (seenKeys.has(key)) {
        throw new CslSnapshotError('shape', `duplicate entry key ${key} at results[${i}]`);
      }
      seenKeys.add(key);
      entries.push({
        key,
        id: r.id,
        name: r.name,
        altNames: strings(r.alt_names, `results[${i}].alt_names`),
        source: r.source,
        type: strOrNull(r.type),
        countries: [...countries],
        programs: strings(r.programs, `results[${i}].programs`),
        sourceListUrl: strOrNull(r.source_list_url),
        fingerprint: await sha256Hex(canonicalJson(r)),
      });
      if (opts.onEntry) await opts.onEntry(r, key);
    }
  };

  for await (const chunk of chunksOf(input)) {
    hash.update(chunk);
    await take(reader.write(decoder.decode(chunk, { stream: true })));
  }
  await take(reader.write(decoder.decode()));
  const { entries: last, root: doc } = reader.end();
  await take(last);
  const sha256 = hash.hex();

  if (!isObj(doc) || doc.results !== STREAMED_RESULTS) {
    throw new CslSnapshotError('shape', 'CSL file has no "results" array');
  }
  if (entries.length === 0) {
    throw new CslSnapshotError('shape', 'CSL file has an empty "results" array');
  }
  if (typeof doc.search_performed_at !== 'string') {
    throw new CslSnapshotError('shape', 'CSL file has no "search_performed_at" string');
  }
  const searchPerformedAt = doc.search_performed_at;
  if (typeof doc.total !== 'number' || entries.length !== doc.total) {
    throw new CslSnapshotError('total-mismatch', `results has ${entries.length} entries but total is ${String(doc.total)}`);
  }
  const previous = opts.previousEntryCount;
  if (previous !== undefined && previous > 0 && entries.length < previous * (1 - maxDrop)) {
    throw new CslSnapshotError('sharp-drop', `entry count fell from ${previous} to ${entries.length}, beyond the ${maxDrop} allowed drop`);
  }

  // Null-prototype maps: a source named "constructor" or "__proto__" is an ordinary key.
  const counted: Record<string, number> = Object.create(null);
  for (const e of entries) counted[e.source] = (counted[e.source] ?? 0) + 1;
  // The published identity is a plain object (callers may use its prototype methods); fromEntries still makes
  // "__proto__" an own data property. Lookups below stay on the null-prototype map.
  const entriesBySource: Record<string, number> = Object.fromEntries(Object.keys(counted).sort().map((k) => [k, counted[k]!]));
  for (const [source, before] of Object.entries(opts.previousEntriesBySource ?? {})) {
    const now = counted[source] ?? 0;
    if (now < before * MIN_SOURCE_RATIO) {
      throw new CslSnapshotError(
        'source-drop',
        `source "${source}" fell from ${before} to ${now} entries${now === 0 ? ' (missing from the file)' : ''}, below ${MIN_SOURCE_RATIO * 100}% of the previous count`,
      );
    }
  }

  const sourcesUsed = Array.isArray(doc.sources_used) ? doc.sources_used : [];
  const identity: SnapshotIdentity = {
    searchPerformedAt,
    sources: sourcesUsed.filter(isObj).map((s) => ({
      source: typeof s.source === 'string' ? s.source : '',
      sourceLastUpdated: strOrNull(s.source_last_updated),
      lastImported: strOrNull(s.last_imported),
    })),
    entryCount: entries.length,
    entriesBySource,
    sha256,
    contentSha256: await contentHashOf(entries),
  };
  return { identity, entries };
}
