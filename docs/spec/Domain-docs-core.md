# Domain: docs-core

`docs-core` is the shared reader library for native catch-up Docs. It parses documents, anchors comments to text, merges review files, derives lifecycle state, and validates every Docs file before anyone trusts it. The Docs web app, the Docs publisher, and the remote agent tools all import it, so the app and the agent can never disagree about what a document, a block or a comment is. The file formats and lifecycle are specified in [Domain-docs](Domain-docs); this page covers the library that implements them.

## Responsibility

| Concern | Rule |
| --- | --- |
| Which lines are markup and which are text | Fenced code is literal; `<!-- ... -->` comments, which may span lines, are hidden |
| Document body → header, title and blocks | Every visible line after an anchor belongs to that block; content before the first anchor becomes block `b0` so a hand-edited document still renders and can still be commented on |
| Linking documents and the review set | `doc:` links, route parsing, a cycle-safe traversal with a depth cap |
| Pinning a comment to text | Quote plus context scoped to a block; re-anchoring falls back from same block, to anywhere in the document, to *outdated* |
| User comments and agent replies | Merge by id, derive state |
| Trusting input | Schema, size and cross-file checks |
| "Long enough to deserve a document?" | Visible journal words |
| Storage paths | `docs/<id>/doc.md`, `review.json`, `response.json`, `history/rNNNN.md` |

The principal modules are `packages/docs-core/src/grammar.js`, `packages/docs-core/src/doc.js`, `packages/docs-core/src/links.js`, `packages/docs-core/src/anchor.js`, `packages/docs-core/src/review.js`, `packages/docs-core/src/validate.js`, `packages/docs-core/src/readLoad.js` and `packages/docs-core/src/index.js` (in the order of the rows above).

## Design decisions

**One grammar for journals and Docs.** A document body is written in exactly the journal's markdown subset, so the journal parser in `src/journalChat.js` imports the fence mask from `grammar.js`. The alternative, two parsers that "should agree", is how a line becomes a comment in one reader and text in the other.

**One read-load measure, shared.** The threshold that decides when a journal earns a catch-up document counts visible words only (comments and markers stripped) and lives in `readLoad.js` so the agent and the app never disagree about it.

**Comments are never lost.** A comment whose quote can no longer be found is kept and listed as *outdated*; it is not dropped, and an ambiguous repeated quote that cannot be resolved by stored offset or context is also marked outdated rather than guessed. Block ids are carried forward across revisions only for unique exact or similar matches, never across ambiguous duplicates, and a retired id is never reused.

**Review files merge deterministically.** `review.json` is app-owned but may be written from several devices, so comments union by id; for the same id the higher `clock` wins, with a deterministic tie-break, which makes the merge commutative and idempotent. A comment becomes resolved when the agent dispositions it, and a reopen overrides older dispositions.

**Readers validate defensively and ignore unknown fields.** A reader refuses a document, index or review file that breaks its schema (for example a negative anchor offset) or exceeds its size limit, instead of rendering partial data.

## Required behaviour

- A document tolerates a BOM and CRLF, treats headings and anchors inside fences as literal code, and exposes the bold status line.
- Unanchored drafts split into renderable blocks; change detection flags only new and edited blocks.
- Anchors capture quote, prefix and suffix, disambiguate repeats by context, and span multiple blocks with start and end blocks.
- `doc:` hrefs round-trip through hash routes; the review set walk is cycle-safe with a depth cap.
- Validation: the index schema, review and response schemas, document stamp and title against the index entry, and the size ceilings below.

> [!NOTE]
> **Technical detail: exports and limits.** Optional; the sections above state the behaviour.

<details>
<summary><strong>Show the exported functions, constants and size limits</strong></summary>

```js
// doc.js
parseDoc, parseDocHeader, parseDraftBlocks, assignBlockIds, changedBlockIds, outline, blockPlainText, statusLine
// anchor.js
makeAnchor, quoteSelector, findQuote, reanchor, isMultiBlock, CONTEXT_CHARS
// links.js
DOC_ID_RE, docHref, parseDocHref, isDocHref, extractDocLinks, linkedFrom, reviewSet, parseRoute
// review.js
INTENTS, INTENT_META, RESOLVING_DISPOSITIONS, REVIEW_VERSION, emptyReview, parseReview, parseIndex,
parseResponse, mergeReviews, serializeReview, submitDrafts, commentStatus, reopenComment, deriveDocState,
newCommentId, newReviewId
// validate.js
DOCS_LIMITS, DocsDataError, validateDocText, validateIndexText, validateReviewText, validateResponseText,
docBodyByteLength, docsByteLength
// readLoad.js
journalReadLoad, DEFAULT_CATCHUP_THRESHOLD
// index.js
DOCS_DIR, DOCS_INDEX, docPath, reviewPath, responsePath, historyPath   // history: r0001.md
```

`DOCS_LIMITS`: document body 256 KiB, index 1 MiB, review file 1 MiB, review-set total 2 MiB. Identifiers: documents `d-` plus six or more lowercase alphanumerics, blocks `b1`, `b2`, …, comments `c_…`, review batches `rv_…`. Intents: `approve`, `question`, `do-more`, `note`. Dispositions: `answered`, `done`, `needs-you`, `declined`.

Document header and first lines:

```markdown
<!-- docs v1 id=d-7kx2m4 rev=4 published=2026-09-30T21:40:00Z by=overnight-agent -->
# Task 123: Mortgage refinance options

<!-- @b1 -->
**Status: 2 options ready — tell me which one to lock.**
```

</details>

## Failure modes

An invalid file raises a data error naming the file and field; the reader treats a missing file differently from an unreadable or truncated one (an empty review is valid, a malformed one is an error). Corrupt Docs data is surfaced, never rendered as an empty review. The publisher side is in [Domain-docs-publisher](Domain-docs-publisher).
