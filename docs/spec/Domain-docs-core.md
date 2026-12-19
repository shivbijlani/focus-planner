# Domain: docs-core

`docs-core` is the shared, dependency-free library that defines what a native catch-up Doc **is**: how it is parsed, how block ids survive edits, how comments anchor to text, how reviews merge across devices, and how every file is validated. The Docs app and the `fp-docs` publisher both import it, so the writer and the reader of a Doc can never disagree about its format. The normative file formats, lifecycle and test vectors are in [Domain-docs](Domain-docs); this page covers the library's responsibilities and the decisions behind them.

## Responsibility

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Concern | Decision and rationale |
| --- | --- |
| **One grammar for journals and Docs** | A Doc body uses exactly the journal's markdown subset. Fenced code is literal and `<!-- ... -->` comments (which may span lines) are hidden. `src/journalChat.js` imports `fencedLineMask` from the same module, so the journal parser and the Docs parser cannot drift apart. Rejected: a second Markdown dialect for Docs. |
| **Block model** | A Doc is a header, a title and blocks. Block anchors are assigned by the publisher; every visible line after an anchor belongs to that block. Content before the first anchor becomes block `b0`, so a hand-edited Doc still renders and can still be commented on. |
| **Stable block ids** | Republishing carries ids for unique exact and similar blocks, never reuses a retired id, and refuses to carry an id across ambiguous duplicates. Comments reference block ids, so an id that moved would attach a comment to the wrong text. |
| **Quote anchoring** | A comment anchors to a quoted passage with a block offset and optional prefix and suffix (W3C TextQuote style). Re-anchoring tries the same block, then the quote anywhere, and otherwise marks the comment **outdated**. An outdated comment is kept and listed, never lost. Multi-block selections carry start and end blocks. |
| **Review merge** | The user's `review.json` is app-owned but written by several devices, so comments merge by id: newer logical clock wins, a deterministic serialization tie-break settles equal clocks, and the merge is commutative and idempotent. |
| **Derived lifecycle** | A comment is resolved when the agent dispositions it; a reopen overrides older dispositions. The Doc's state is derived from the files, never stored. |
| **Review set** | `doc:` links between Docs define a review set, walked cycle-safely with a depth cap, so a primary Doc and its supporting Docs are reviewed together. |
| **One catch-up threshold** | The threshold measure counts visible journal words (comments and markers stripped). It lives here so the agent and the app share one definition and never disagree about when a journal has grown long enough to need a Doc. |
| **Fail-closed validation** | Readers validate index, Doc stamp, review and response against schemas, ignore unknown fields, and refuse oversized or malformed input instead of guessing. |

</details>

## Principal modules

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports |
| --- | --- |
| `packages/docs-core/src/doc.js` | `assignBlockIds`, `blockPlainText`, `changedBlockIds`, `outline`, `parseDoc`, `parseDocHeader`, `parseDraftBlocks`, `statusLine` |
| `packages/docs-core/src/grammar.js` | `fencedLineMask`, `splitLines`, `trimBlankEnds`, `visibleLines`, `walkVisibleLines` |
| `packages/docs-core/src/anchor.js` | `CONTEXT_CHARS`, `findQuote`, `isMultiBlock`, `makeAnchor`, `quoteSelector`, `reanchor` |
| `packages/docs-core/src/links.js` | `DOC_ID_RE`, `docHref`, `extractDocLinks`, `isDocHref`, `linkedFrom`, `parseDocHref`, `parseRoute`, `reviewSet` |
| `packages/docs-core/src/review.js` | `INTENTS`, `INTENT_META`, `RESOLVING_DISPOSITIONS`, `REVIEW_VERSION`, `commentStatus`, `deriveDocState`, `emptyReview`, `mergeReviews`, `newCommentId`, `newReviewId`, `parseIndex`, `parseResponse`, `parseReview`, `reopenComment`, `serializeReview`, `submitDrafts` |
| `packages/docs-core/src/validate.js` | `DOCS_LIMITS`, `DocsDataError`, `docBodyByteLength`, `docsByteLength`, `validateDocText`, `validateIndexText`, `validateResponseText`, `validateReviewText` |
| `packages/docs-core/src/readLoad.js` | `DEFAULT_CATCHUP_THRESHOLD`, `journalReadLoad` |
| `packages/docs-core/src/index.js` | `DOCS_DIR`, `DOCS_INDEX`, `docPath`, `historyPath`, `responsePath`, `reviewPath` (and re-exports of all modules above) |

</details>

> [!NOTE]
> **Technical detail: on-disk layout and limits.** Optional format constants.

<details>
<summary><strong>Show paths, id patterns and size limits</strong></summary>

```
docs/index.json                  # registry: version 1, tasks{taskId -> docId}, docs{docId -> entry}
docs/<docId>/doc.md              # current revision
docs/<docId>/review.json         # user -> agent comments
docs/<docId>/response.json       # agent -> user dispositions
docs/<docId>/history/r0004.md    # prior revision snapshots, four-digit zero padded

doc header:  <!-- docs v1 id=d-7kx2m4 rev=4 published=2026-09-30T21:40:00Z by=overnight-agent -->
block anchor: <!-- @b1 -->

ids:  doc  ^d-[a-z0-9]{6,}$   block ^b[1-9][0-9]*$   comment ^c_[A-Za-z0-9_-]+$   review ^rv_[A-Za-z0-9_-]+$
intents:      approve | question | do-more | note
dispositions: answered | done | needs-you | declined
limits:       doc body 256 KiB; index 1 MiB; review 1 MiB; whole review set 2 MiB
```

</details>

## Behavioural requirements

From `doc.test.js`, `anchor.test.js`, `review.test.js` and `validate.test.js`:

- Parsing reads the header, title and anchored blocks; anchors and headings inside fences are literal code; unanchored drafts split into renderable blocks; unanchored content goes to `b0`; BOM and CRLF are tolerated; long malformed header attributes are scanned in linear time.
- Change detection flags only new and edited blocks; outline lists heading blocks; plain text strips markdown.
- The fence mask matches the journal rule; visible lines drop comments including multi-line ones; an unterminated comment with repeated open markers is not rescanned.
- Anchors capture quote, prefix and suffix, disambiguate repeats with context, use the stored offset for a repeated quote and mark unresolved ties outdated, and anchor multi-block selections to start and end blocks.
- `doc:` links parse, extract in order without duplicates, round-trip as hash routes, and the review set walk is cycle-safe with a depth cap.
- Review merge unions comments from two devices by id, newer clock wins, equal clocks use the specified tie-break, merging is commutative and idempotent, and serialization is stable and parsed defensively.
- A comment resolves when dispositioned; reopen overrides older dispositions; the lifecycle state derives from the files.
- Validation checks the index, review and response schemas while ignoring unknown fields, rejects a negative anchor offset and invalid required fields, checks the Doc stamp and title against its index entry, and refuses an oversized Doc, index or review file.
- The read-load measure counts visible words only.

## Failure modes

- **Corrupt or oversized input** raises a `DocsDataError`; callers must surface it as an explicit error rather than showing an empty review.
- **Ambiguous duplicate blocks** get fresh ids rather than inherited ones, so a comment may become outdated instead of mis-anchored.
- **Unsolved sync conflicts** in the app's open Doc (#868) and renderer gaps with soft-wrapped lines (#867) are open; see [Roadmap](Roadmap).
