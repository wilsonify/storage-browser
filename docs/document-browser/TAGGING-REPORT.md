# Tagging report

Live catalogue: `https://document-browser.tom-andrew-wilson.workers.dev/`

Completed 2026-12-07. This report covers the classification of every catalogued
document, the vocabulary created for it, the bulk application, and the
reconciliation against the live API. Document contents are not reproduced here.

## Result at a glance

| Measure | Result |
| --- | ---: |
| Catalogued documents | 4,298 |
| Documents with at least one subject tag | 4,298 (100%) |
| Documents with no tags | 0 |
| Tags in the app | 75 |
| Tags with at least one document | 69 |
| Tag links | 22,445 |
| Average tags per document | 5.22 |
| Maximum tags on one document | 9 |
| High-confidence classifications | 2,900 (67.5%) |
| Medium-confidence classifications | 1,235 (28.7%) |
| Low-confidence / `Needs Classification` | 163 (3.8%) |
| Byte-identical `Duplicate` rows | 464 |
| `Reference Copy` derivatives | 361 |
| `Sensitive` credential/identity rows | 24 |
| Metadata mismatches after reconciliation | 0 |
| Etag, size or S3-date mismatches | 0 |
| Documents whose existing tags were removed | 0 |

The 163 low-confidence rows are listed individually in
`TAGGING-EXCEPTIONS.md`.

## Scope and guardrails

In scope: classify every catalogued row, create the needed tags, apply the tags,
verify them through the live API and UI, and document the result.

Out of scope and not done:

- no application, Worker, schema or infrastructure changes;
- no S3 object writes, moves, renames or deletions;
- no tag deletions (the 18 pre-existing tags are intact);
- no date, correspondent, document-type or reviewed-state changes;
- no commit, push or pull request;
- no Cloudflare Access changes or auth bypass.

All writes went through the app's documented `PATCH /api/documents/bulk` and
`POST/PATCH /api/tags` routes from the authenticated page. No new endpoint was
invented.

## Baseline

- 4,298 catalogued documents.
- 18 existing tags, all roots. Only three had links:
  `Historical Records` (1), `Personal Address History` (1), `Residential History`
  (1), all on `addresses.txt` (id 3187).
- One `Personal` correspondent, one `Personal` document type, both on
  `addresses.txt`.
- `addresses.txt` was the only reviewed document.
- Folder distribution: `School/` 1,811, `paperless/` 1,171, `Chords/` 1,037,
  `Taxes/` 85, `mortgage-statements/` 84, `mortgage/` 53, `profile/` 27, plus
  smaller folders and six root files.

The full baseline, including each document's object key, etag, size and S3 date,
is preserved in `.wrangler/tagging/state.ndjson`.

## Method

### 1. Snapshot and rules

Every row was paged through the app and stored with its id, object key,
filename, folder, extension, size, etag, S3 date, existing tags and metadata.
Folder and filename rules were then applied to all 4,298 rows. The rules cover
the `School/` course tree, `Chords/`, `Taxes/`, the mortgage folders, `profile/`,
the paperless archive and its derivatives, and the root files.

### 2. Content features for ambiguous paperless material

Text features were extracted in the browser with PDF.js for paperless stems whose
folder and filename were not decisive. Only category/keyword features were kept;
no raw document text was stored, copied into a report or sent anywhere.

- 188 stems attempted.
- 153 produced usable features.
- 35 failed, including 5 with no text layer (153 + 35 = 188).
- A second pass attempted the remaining text-bearing stems: 44 gained a category,
  15 had no matching category and 18 produced an error.
- Content features were applied only to purely numeric paperless filenames. This
  fixed an early bug where a descriptive name such as `lease2016JUL24.pdf` was
  being matched to unrelated paperless stem `2016`.

### 3. Mapping and confidence

The mapping combines folder/name rules, content features and derivative rules.
Confidence is:

- **High** — folder, filename and, where used, content agree; or the document is
  an unambiguous artifact/derivative.
- **Medium** — the family is clear but the narrower purpose is inferred from one
  signal, or the row is a paperless original/archive copy classified from
  content.
- **Low** — evidence is insufficient. The row still gets a broad subject tag and
  `Needs Classification`; it is listed in the exceptions report.

Method distribution:

| Method | Documents |
| --- | ---: |
| Folder/name rules | 3,505 |
| Content features | 451 |
| Artifact rules | 257 |
| Derivative rules | 85 |

### 4. Application

Tags were created with parent and description, then assignments were grouped by
missing-tag signature and applied in batches of at most 100 documents and 20 new
tags per request.

- 57 tags created: `Workflow` root + 56 used children.
- 18 existing roots updated with a description and colour only.
- 221 initial bulk requests; 21,730 links.
- 11 parent-normalisation requests; 884 links.
- 15 correction requests; 627 inappropriate links removed and 6 links added.
- 22 duplicate-normalisation requests; 449 subject links added across 456 groups.
- 23,069 links added and 627 removed overall; with the 3 pre-existing links the
  final total is 22,445.
- 0 request errors, 0 partial responses, 0 warnings.

The first correction removed `Data & Datasets` from two Chords data files and
`Research` from eight literature/archive papers where the `Education` parent
would have been false. The school-rule corrections tightened three over-broad
rules: `Textbooks` (533 removed in total: 532 broad data/code/lab matches and 1
final lab chapter; 3 added), `Exams` (24 removed in total: 14 `example` matches
and 10 study artifacts) and `Research` (60 removed), and added the three globally
missed byte-identical `Duplicate` rows. A final duplicate-normalisation pass
unioned the subject tags
of all 456 hash groups, so byte-identical copies and their primaries now have the
same subject tags; 449 links were added and 0 subject mismatches remain. Subject
parent links were also normalised: every subject child now carries its parent.
The only remaining parent gaps are the four `Workflow` children, by design.

### 5. Reconciliation

All 4,298 rows were re-fetched after each phase; the final pass (`tj.verify6`)
followed duplicate normalisation and checked:

- 4,298 / 4,298 expected rows, 0 missing ids, 0 extra ids;
- 0 documents without tags;
- every desired tag present, and no tag present that was not desired;
- 0 differences in object key, filename, folder, extension, size, etag, S3 date,
  document date, correspondent, document type, status or reviewed timestamp;
- the three pre-existing tag links still present;
- maximum 9 tags on a document, average 5.22.

The CSV was independently checked against the verified state: 4,298 data rows,
10 columns, 4,298 unique ids, non-empty tags, and every row's filename, folder,
extension, size, etag, confidence, method and tags matching
`.wrangler/tagging/state.ndjson`.

### 6. UI persistence

The app was reloaded and checked through its rendered pages:

- Tags page: 75 tags, all with descriptions, and counts matching the API
  (for example `Technology` 802, `Household` 178, `Legal` 155, `Duplicate` 464,
  `Textbooks` 17, `Exams` 52, `Research` 34, `Needs Classification` 163).
- Document pages spot-checked across families (13 documents): address list, tax
  return, mortgage statement duplicate and its canonical original, school
  assignment, Chords checkpoint notebook, unclassified archive scan, unsupported
  duplicate, property-tax bill, credential file, auto-insurance confirmation,
  unsupported school copy, and a radon/maintenance record.
- Tags persisted across reloads and hash navigation.

No document content was captured in the checks; only tag labels and headings
were read.

## Taxonomy

- 18 pre-existing roots reused unchanged.
- 1 new `Workflow` grouping root.
- 56 new child tags, each used by at least one document.
- 75 tags total; 69 have direct documents.
- 6 grouping roots have no direct documents: `Correspondence`, `Creative`,
  `Family`, `Medical`, `Travel`, `Workflow`.
- 19 proposed children were not created because no document needed them. They
  are listed in `TAG-TAXONOMY.md` so the vocabulary can grow without inventing
  empty tags.

Subject families (direct document counts; a document can contribute to more than
one family):

| Family | Documents | Notable children |
| --- | ---: | --- |
| Education | 2,372 | College 2,372, Coursework 2,035, Textbooks 17, Data & Datasets 654, Statistics 892 |
| Reference | 1,132 | Research Papers 9, Manuals & Guides 88, Hobby Guides 9 |
| Music | 1,037 | Guitar 1,037, Chord Charts 1,037, Cover Songs 1,033, Lyrics 516 |
| Technology | 802 | Programming 728, Development Artifacts 289, Configuration 68, Security 27 |
| Financial | 599 | Mortgage 309, Banking 252, Statements 238, Taxes 171, Tax Returns 114 |
| Historical Records | 548 | Scanned Archive 546 |
| Household | 178 | Real Estate 161, Rental 11, Property Tax 4, Home Maintenance 2 |
| Legal | 155 | Contracts 154, Leases 11 |
| Work | 13 | Employment History 11, Résumé 2, Projects 2, Presentations 2 |
| Administrative | 12 | Government Records 7, Identity 2, Forms 2 |
| Automotive | 6 | Vehicle Records 5, Vehicle Insurance 1 |
| Personal Address History | 2 | — |
| Residential History | 13 | — |
| Correspondence, Creative, Family, Medical, Travel | 0 | Roots retained; no documents needed them |

`Workflow` has 0 direct documents and four meta children: `Needs Classification`
163, `Duplicate` 464, `Reference Copy` 361, `Sensitive` 24. It is a grouping root,
not a subject tag.

`Personal Address History` (address lists) and `Residential History`
(proof-of-residence documents) were kept distinct. They overlap on `addresses.txt`
and its paperless copy; both tags are preserved on those rows. The overlap is
intentional, not a duplicate assignment.

## Duplicate and derivative evidence

Duplicate detection used SHA-256 of the fetched bytes, never the filename alone:

- 1,222 candidate documents hashed; 0 unresolved hash errors.
- 596 exact filename+size candidate groups plus 4 normalised `(copy)` groups.
- All 1,222 hashes were then grouped globally; 456 distinct hash groups have more
  than one member.
- 464 rows marked `Duplicate`; one canonical primary kept per global hash group.
- The global grouping caught three pairs the candidate groups had missed
  (`1235`, `3118`, `3130`); all three are now `Duplicate`.
- Canonical preference: paperless originals, then archive, then root-level
  copies, then unsupported derivatives; `(copy)` in a filename adds a penalty but
  is not proof.
- 31 filenames contain `(copy)`. Only the ones whose bytes actually matched were
  marked duplicate; several `(copy)` files differ and remain distinct.
- The two 516-file Chords sets have identical names but different bytes and were
  not marked duplicate.

`Reference Copy` is separate: 361 rows, limited to OCR `.txt` derivatives, WebP
thumbnails, notebook checkpoints and lock/artifact files. It is not a synonym for
"duplicate" or "old".

## Sensitive material

24 rows are marked `Sensitive` from credential/identity evidence: private-key
material, key configuration, recovery/PIN files and the address lists. The
report does not reproduce those filenames. `Sensitive` is a handling flag, not a
subject tag; those rows also carry their normal subject tags.

## Limitations

- **Not every file was read.** Folder/name rules classified 3,505 rows; content
  features were used for 451. This is a metadata-first classification, not a
  manual content review of 4,298 documents.
- **Mixed evidence gaps.** 163 rows (3.8%) are flagged and listed: 96 source
  extraction failures (including archive, original, image, text and thumbnail
  rows inheriting an unreadable stem), 10 text rows with no matching category,
  24 no-text/anonymous scans, 32 with no reliable category, and 1 unlabelled
  note. None was guessed.
- **Malformed PDFs.** 35 paperless stems fail PDF.js parsing, including 5 with no
  text layer; the originals also fail. Their archive/original/thumbnail rows
  account for most of the `Needs Classification` count.
- **Office files and unsupported formats.** These were classified from folder and
  filename, not opened.
- **Duplicate search is candidate-based, not all-pairs.** Candidates were rows
  sharing a filename and size, or a `(copy)`-normalised name and size. A
  byte-identical pair with unrelated names would not be in the candidate set.
  Within the candidates, every hash comparison was exact and all 1,222 hashed
  rows were grouped globally; that is how the three cross-name pairs were found.
- **Counts are document rows, not unique source documents.** Paperless archive,
  original and thumbnail rows for the same source are separate catalogue entries,
  so family counts overstate unique documents. This is intentional; each row is
  individually tagged and searchable.
- **Tag counts are direct counts.** Parent tags roll up conceptually, but the app
  count on a parent is the number of rows directly carrying that parent. The
  taxonomy doc states the parent rule.
- **Sensitive coverage is evidence-based.** It is not a guarantee that every
  sensitive document in the catalogue was found.

## Deliverables

The CSV is private operational metadata. It necessarily contains catalogue
filenames, including an email-like filename and an address-like filename, so it
should be kept with the local state rather than published. No document content,
credential value or medical detail is present in it.

- `docs/document-browser/TAG-TAXONOMY.md` — definitions, inclusion/exclusion
  criteria and examples for every tag.
- `docs/document-browser/TAGGING-REPORT.md` — this report.
- `docs/document-browser/TAGGING-EXCEPTIONS.md` — all 163 low-confidence rows
  with id, filename, folder and reason.
- `docs/document-browser/TAGGING-MAPPING.csv` — 4,298 rows: id, object key,
  filename, folder, extension, size, etag, confidence, method, tags.
- `.wrangler/tagging/state.json` — snapshot summary, tag table, apply state,
  duplicate ids and duplicate subject-normalisation totals.
- `.wrangler/tagging/state.ndjson` — one verified record per document, including
  baseline metadata, existing tags, confidence, method and final tags.
- `.wrangler/tagging/duplicate-groups.json` — 456 SHA-256 groups, each with hash,
  primary id and member ids.
- `.wrangler/tagging/rules.md` — rule version and the corrected school, duplicate
  and confidence rules.
- `.wrangler/tagging/check-csv.mjs` — the full CSV/state consistency check.
- `.wrangler/tagging/check-deliverables.mjs` — checks every taxonomy count and
  example, report headline/family counts, duplicate flags and duplicate subject
  matching.
- `.wrangler/tagging/README.md` — the full local-state inventory and resume steps.

`.wrangler/` is gitignored, so the resumable state is local and is not part of a
commit.

## Acceptance checklist

- [x] 4,298 / 4,298 mapping rows.
- [x] 0 documents without a subject tag.
- [x] Every assigned tag present after a full re-fetch.
- [x] UI reload and 13-document spot check across families.
- [x] Existing 18 tags, correspondent/type, reviewed state and every S3 etag
      preserved.
- [x] Report counts reconcile with the app's tag page and verified state.
- [x] Every low-confidence row listed by id/filename.
- [x] No application code, schema, infrastructure or S3 writes.
- [x] No tag deletions, no commit, no push, no PR.
