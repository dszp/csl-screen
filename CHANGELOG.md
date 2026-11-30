# Changelog

All notable changes to `@dszp/csl-screen` are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] — 2026-11-30

### Changed

- `loadSnapshot` reads the file as a stream, whatever the input, so memory holds the slim entries and
  one raw entry rather than the whole document. It also accepts a `ReadableStream<Uint8Array>` (such
  as a `fetch` response body) or an `AsyncIterable<Uint8Array>`. For a well-formed list the result is
  identical to 0.2.2: the same `sha256`, `contentSha256` and fingerprints.
- Padding guard. An array inside an entry longer than `MAX_ENTRY_ARRAY` (1,000) loses its blank rows
  (objects whose every value is `""` or `null`) before the entry is fingerprinted. If it is still
  longer, the load fails with a `shape` error.
- Memory bounds on any input. One entry may hold at most `MAX_ENTRY_SIZE` (2,000,000: string
  characters plus 32 per value and key; the largest real entry measures about 38,000), nesting may
  not exceed `MAX_DEPTH` (32), and no string may exceed `MAX_STRING_CHARS` (1,000,000). Exceeding
  one fails the load with a `shape` error rather than exhausting memory. In November 2026 the published list carried an Entity List entry with
  1,041,896 blank addresses (79 MB, three times the rest of the list). That entry now loads with an
  empty `addresses` array, and its fingerprint differs from 0.2.2's.

### Added

- `LoadSnapshotOptions.onEntry(entry, key)`: called with each checked raw entry as it is read, so a
  caller can keep raw entries without the library holding them all.
- Exports `MAX_ENTRY_ARRAY`, `MAX_ENTRY_SIZE`, `MAX_DEPTH`, `MAX_STRING_CHARS` and the `SnapshotSource` type.

## [0.2.2] — 2026-10-19

### Added

- `genericPartyTokens` (default `DEFAULT_GENERIC_PARTY_TOKENS`: `apple`, `score`, `test`): a one-token
  party name on the list matches by `within` only as the listed name's first token, so a company
  named "Test" no longer flags every listed name containing the word "test". Each word was measured
  on real customer names. Other party names, and `genericTokens`, are unchanged. The result's
  `matcher` reports the list. `MATCHER_VERSION` is `3`.

## [0.2.1] — 2026-10-19 (tagged, not published)

Tagged but never published to npm. It added the party-name words to `genericTokens`, so each list
also restricted the other rule without being measured in that direction (a company named just
"United" would have matched a listed name only as its first word). 0.2.2 replaces it.

## [0.2.0] — 2026-10-19 (tagged, not published)

Tagged but never published to npm. It restricted every one-token party name in `within` to the
listed name's first token, which would also have missed a real listed entity ("Melli" inside
"Bank Melli"). 0.2.1 replaces it.

## [0.1.1] — 2026-10-18

The library's code and API are unchanged from 0.1.0.

### Changed

- Releases are published from GitHub Actions through npm trusted publishing, so each version from
  0.1.1 on carries a provenance statement linking it to the commit and workflow that built it.
- Tests cover the content hash for an added entry, a removed entry, and an empty list.
- The README links [dszp/csl-history](https://github.com/dszp/csl-history), a public history of the
  list that a run's `contentSha256` or `sha256` can be looked up in.

## [0.1.0] — 2026-10-17

First release.

### Added

- `loadSnapshot` parses the Consolidated Screening List bulk JSON file into a compact snapshot. The
  snapshot records the list's identity: search time, per-list update times, entry count, per-list
  entry counts, and a SHA-256 of the downloaded bytes. Loading fails with a typed
  `CslSnapshotError` when the file is truncated, empty, malformed, shorter than its own `total`, or
  has lost entries since a previous load (`previousEntryCount`, `previousEntriesBySource`).
- `screen` matches parties against every listed name and alias with four rules: exact (also
  ignoring spaces), contains, within, and similar (Jaro-Winkler capped by token coverage). The
  threshold, stop words and index token length are options. Contains also joins two or three
  adjacent party tokens, so a separator typed inside a listed word does not hide it. A one-word
  listed entity name matches in any position of the party name, except the words in
  `genericTokens` (default `DEFAULT_GENERIC_TOKENS`), which match only as the first token.
- `makeDecision`, `applyDecisions` and `parseDecisions` record a reviewer's ruling on a flag. A
  clearance holds only while the party's normalised name and a fingerprint of the whole list entry
  are unchanged.
- `toCsv` and `toMarkdown` render evidence. The CSV guards against spreadsheet formula injection,
  and the Markdown escapes names.
- `@dszp/csl-screen/autotask` and `@dszp/csl-screen/onebill` map source records to parties.
- `SnapshotIdentity.contentSha256` and `contentHashOf`: a hash of the entries alone, unchanged by
  `search_performed_at` or a list's `last_imported`, so it changes only when the list's content does.

- Names are folded to ASCII for Latin letters that have no accent decomposition (`ß`, `æ`, `œ`, `ø`,
  `ł`, `đ`, `ð`, `þ`, `ı`), and every combining mark and format character (zero-width space, soft
  hyphen, bidi mark, variation selector) is deleted, so an invisible character inside a word does
  not split it. A party name that still has a letter outside the Latin alphabet, or a control,
  private-use or unassigned character, is reported as unscreenable
  (`reason: 'unreadable-characters'`, exported check `hasUnreadableCharacters`), because such a
  character would otherwise split a word and hide a listed match.

### Known limitations

- A misspelling inside a word (for example a dropped letter) is not caught.
- A listed one-word name in `genericTokens` matches only as the party's first token. The list is
  an option.
- A listed word split into four or more pieces inside a longer party name is not caught.
- Only organisation names are screened, and only against the US list. Names with letters outside the
  Latin alphabet are reported as unscreenable.
