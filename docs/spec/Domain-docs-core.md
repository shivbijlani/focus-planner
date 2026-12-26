# Domain: docs-core

`docs-core` is the pure, dependency-free library that **defines what a native catch-up Doc is**: how a `doc.md` body is read into blocks, how a comment finds its place in a document that has since changed, how two devices' review files merge, how a document's lifecycle state is derived, and how every JSON file is validated before anything trusts it. The Docs app, the publisher CLI, the Overnight Agent's Docs loop and the remote planner tools all import it, so they cannot disagree about the format. The normative contract for the files themselves is [Domain-docs](Domain-docs); the byte-level samples are in [Data-Formats](Data-Formats); the write path is [Domain-docs-publisher](Domain-docs-publisher).

## Responsibility

The library holds six concerns, each in its own module:

| Concern | What it decides |
| --- | --- |
| Journal grammar | What counts as markup and what counts as text. A document body is written in exactly the journal's Markdown subset, so two rules are shared: fenced code is literal, and `<!-- … -->` comments (which may span lines) are hidden. The journal parser imports the fence rule from here, so the journal and Docs readers cannot drift apart. |
| Document parsing | `doc.md` becomes a header, a title and an ordered list of blocks. Block anchors are assigned by the publisher; every visible line after an anchor belongs to that block until the next anchor. Content before the first anchor becomes block `b0`, so a hand-edited document still renders and can still be commented on. |
| Block identity | Which blocks are new or edited, and how ids carry from one revision to the next. |
| Anchoring | Where a comment lands when the document has changed. |
| Review state | Merging review files, status of each comment, derived state of the document. |
| Validation | Refusing malformed or oversized input, identically in every reader. |

## Design decisions and rejected alternatives

- **Block ids are carried, never reused.** A new revision keeps a block's id when the block matches a previous one exactly or unambiguously by similarity; it does not carry an id across ambiguous duplicate blocks, and it never reuses an id that was ever retired. The rejected alternative was numbering by position: inserting one paragraph would silently retarget every later comment. Retired ids stay retired even after their history snapshots rotate out of the publisher's retention.
- **Quote anchoring, scoped to a block.** A comment stores the quote, a 32-character prefix and suffix as context, and the block offset. Multi-block selections also store the end block and the start and end quotes. Re-anchoring tries, in order: same block and quote, then the quote anywhere in the document, then **outdated**. An outdated comment is kept and listed, never lost. Rejected: character offsets (they break on any edit) and dropping comments that no longer match (silent data loss). Repeated quotes are disambiguated by context, then by the stored offset, and an unresolved tie is marked outdated rather than guessed.
- **Merge by id, last write wins on a logical clock.** `review.json` is owned by the app but can be written from more than one device, so comments merge by id; the newer `clock` wins; equal clocks use a deterministic tie-break on the serialized form. The merge is commutative and idempotent, and the file's `readRev` takes the maximum. Rejected: whole-file last-write-wins, which would drop a comment made on the other device.
- **Derived state is never stored.** The document's state (awaiting review, review submitted, working), its unread flag and its open and needs-you counts are computed from the three files every time. A stored flag could disagree with the files it summarises.
- **Resolution is the agent's act; reopening is the user's.** A comment is resolved only when the agent gives it an answering disposition (`answered`, `done` or `declined`); `needs-you` keeps it visible as blocking. A reopen overrides older dispositions and is stamped with the revision at which it happened, so only a disposition from a later revision resolves it again.
- **One threshold measure.** "How long is a journal" is the count of visible words, with comments and markers stripped, against a default threshold of 1500. The agent and the app both use this function so they never disagree about whether a catch-up document is warranted.
- **The reader is strict and tolerant in the right places.** Validation refuses missing or malformed required fields, negative anchor offsets and oversized files, but ignores unknown fields, so a newer writer's additions do not break an older reader.

## Behaviour required by the tests

- Parsing: reads the header, title and anchored blocks; treats anchors and headings inside fences as literal code; splits unanchored drafts into renderable blocks; exposes the bold status line; puts unanchored content in `b0`; tolerates a byte-order mark and CRLF; parses quoted header attributes and scans malformed long attributes in linear time.
- Changes and outline: flags only new and edited blocks; lists heading blocks; strips Markdown for plain text; carries unique exact and similar block ids without reusing retired ids; does not carry an id across ambiguous duplicates.
- Grammar: the fence mask matches the journal rule; visible lines drop comments including multi-line ones; an unterminated comment with repeated open markers is stripped without rescanning.
- Read load: counts visible words only.
- Anchoring: captures quote, prefix and suffix; disambiguates repeated quotes with context; uses the stored offset for a repeated quote and marks unresolved ties outdated; re-anchors in the order block, document, outdated; anchors multi-block selections to start and end blocks.
- Links: parses `doc:` hrefs (a whole document, or a block within it); extracts links in order without duplicates; walks the review set cycle-safely with a depth cap; round-trips Docs app routes.
- Review merge: unions comments from two devices by id; newer clock wins and `readRev` takes the maximum; ties break deterministically and the merge is commutative and idempotent; serialization is stable and parsing is defensive.
- Derived state: a comment resolves when the agent dispositions it and a reopen overrides older dispositions; the lifecycle state derives from the files.
- Validation: validates the index schema and ignores unknown fields; validates review and response schemas; rejects a negative anchor offset; refuses invalid required fields in each JSON format; validates a document's stamp and title against its index entry; refuses a document over the body limit, an index over the index limit and a review file over the review limit.

## Limits

| Limit | Value |
| --- | --- |
| Document body | 256 KiB |
| Index file | 1 MiB |
| One review file | 1 MiB |
| Review set (all bodies of a primary and its linked documents) | 2 MiB |
| Review-set traversal | breadth-first, cycle-safe, three hops by default |
| Quote context | 32 characters either side |
| Catch-up threshold | 1500 visible words by default |

## Failure modes

- A malformed or oversized file raises a data error naming the file. Callers report corruption explicitly rather than as a quiet empty state, because "corrupt" and "no comments" mean opposite things for the agent.
- A hand-edited document with no anchors still parses, with its content in `b0`, so it renders and can be commented on; the publisher assigns real block ids on the next publish.
- An unterminated comment marker, even with repeated open markers, must be stripped in a single pass; a test pins linear behaviour.

> [!NOTE]
> **Technical detail: modules, exports and path helpers.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/docs-core/src/grammar.js` | `fencedLineMask`, `splitLines`, `trimBlankEnds`, `visibleLines`, `walkVisibleLines` | The shared journal grammar. |
| `packages/docs-core/src/doc.js` | `assignBlockIds`, `blockPlainText`, `changedBlockIds`, `outline`, `parseDoc`, `parseDocHeader`, `parseDraftBlocks`, `statusLine` | Parsing and block identity. |
| `packages/docs-core/src/anchor.js` | `CONTEXT_CHARS`, `findQuote`, `isMultiBlock`, `makeAnchor`, `quoteSelector`, `reanchor` | Block-scoped quote anchoring. |
| `packages/docs-core/src/links.js` | `DOC_ID_RE`, `docHref`, `extractDocLinks`, `isDocHref`, `linkedFrom`, `parseDocHref`, `parseRoute`, `reviewSet` | `doc:` links, routes and review-set traversal. |
| `packages/docs-core/src/review.js` | `INTENTS`, `INTENT_META`, `RESOLVING_DISPOSITIONS`, `REVIEW_VERSION`, `commentStatus`, `deriveDocState`, `emptyReview`, `mergeReviews`, `newCommentId`, `newReviewId`, `parseIndex`, `parseResponse`, `parseReview`, `reopenComment`, `serializeReview`, `submitDrafts` | Review and response files, merge and derived state. |
| `packages/docs-core/src/readLoad.js` | `DEFAULT_CATCHUP_THRESHOLD`, `journalReadLoad` | The catch-up threshold measure. |
| `packages/docs-core/src/validate.js` | `DOCS_LIMITS`, `DocsDataError`, `docBodyByteLength`, `docsByteLength`, `validateDocText`, `validateIndexText`, `validateResponseText`, `validateReviewText` | Reader validation. |
| `packages/docs-core/src/index.js` | `DOCS_DIR`, `DOCS_INDEX`, `docPath`, `historyPath`, `responsePath`, `reviewPath` | Package entry and storage path helpers. |

```text
docs/index.json                       registry and task binding
docs/<doc-id>/doc.md                  rendered body        (publisher writes)
docs/<doc-id>/response.json           revisions, dispositions (publisher writes)
docs/<doc-id>/review.json             user comments        (the app writes)
docs/<doc-id>/history/r0004.md        revision snapshot, four-digit zero-padded
```

```text
doc id      d-[a-z0-9]{6,}            block id  b[1-9][0-9]*
comment id  c_<base36 time><random>   review id rv_<base36 time><random>
intents     approve | question | do-more | note
dispositions answered | done | needs-you | declined      (the first, second and fourth resolve)
doc header  <!-- docs v1 id=d-7kx2m4 rev=4 published=2026-09-30T21:40:00Z by=overnight-agent -->
```

</details>
