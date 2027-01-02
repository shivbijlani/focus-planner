# Domain: docs-core

`docs-core` is the shared, dependency-free library that defines what a native catch-up **Doc** *is*: how its text is split into blocks, how a comment stays attached to the words it was made on, how two devices' comments merge, how a reviewed document's state is derived from its files, and what every reader must refuse. The Docs app, the publisher, the Overnight Agent and the remote-agent tools all import this one library, so they can never disagree about the format. The product behaviour and normative contract live in [Domain-docs](Domain-docs); the writer that produces these files is [Domain-docs-publisher](Domain-docs-publisher); the file samples are in [Data-Formats](Data-Formats).

## Why one shared library

A Doc is written by one program (the publisher) and read by several (the app, the agent loop, planner-tools). If each reader parsed `doc.md` itself, a hand-edited doc could render in one place and vanish in another. The journal and the Docs body therefore share a single grammar module: fenced code is literal, and `<!-- … -->` comments, which may span lines, are hidden. The journal parser imports its fence rule from here so the two parsers cannot drift (the journal's fenced-code rule is the reason the rule is shared, issue #320, closed). The alternative — a separate Docs markdown dialect — was rejected because a Doc body is written in exactly the journal's markdown subset.

## What the library decides

| Concern | Rule |
| --- | --- |
| Document shape | A doc is a header comment (id, revision, publish time, publisher), a `#` title, then blocks. Each block begins with an anchor comment `<!-- @bN -->`; every visible line up to the next anchor belongs to that block. |
| Hand-edited docs | Content before the first anchor becomes block `b0`, so a doc edited by hand still renders and can still be commented on. Unanchored drafts are split into renderable blocks. BOM and CRLF are tolerated. |
| Fences | Anchors and headings inside fenced code are literal text. |
| Status line | The bold status sentence after the title is exposed separately, so badges and lists can show it. |
| Block ids | When a revision is published, unchanged and edited blocks keep their id when the match is unique (exact, or similar); ids are never reused once retired, and an id is not carried across ambiguous duplicate blocks. Only new and edited blocks are reported as changed. |
| Anchoring | A comment stores the quote, a little prefix and suffix context, and the zero-based block offset. Multi-block selections also store the end block and start/end quotes. |
| Re-anchoring | Same block with the same quote first; then the quote anywhere in the doc; else the comment is **outdated**. An outdated comment is kept and listed, never lost. A repeated quote is disambiguated by context, then by the stored offset; an unresolved tie is outdated rather than guessed. |
| Review merge | `review.json` is app-owned but may be written from several devices. Comments union by id; the higher `clock` wins for the same comment; equal clocks use a deterministic tie-break so merge is commutative and idempotent; the read revision is the maximum. Serialisation is stable. |
| Comment state | A comment is resolved when the agent dispositions it (`answered`, `done`, `declined`; `needs-you` stays blocking); a user reopen overrides older dispositions. The document's lifecycle state is derived from the files, not stored. |
| Links | `doc:<id>` links the whole doc and `doc:<id>#<block>` a block. The *review set* — the primary doc plus the docs it links to — is walked cycle-safely with a depth cap. |
| Catch-up threshold | The journal "read load" is the count of *visible* words (comments and markers stripped). It decides when a task earns a Doc and is shared by the agent and the app so they never disagree. The default is exposed as a constant. |
| Reader limits | Readers validate the index, review, response and doc schemas, ignore unknown fields, and refuse oversized input: 256 KiB for a doc body, 1 MiB for the index, 1 MiB per review file, 2 MiB for a whole review set. A negative anchor offset is refused. A document's stamp and title must match its index entry. |

## Failure modes

A malformed or oversized file never crashes a reader: validation throws a typed data error (`DocsDataError`), and the caller reports corruption explicitly rather than showing an empty or quiet state. Review files are parsed defensively. Attribute scanning of malformed long headers is linear-time, so a hostile doc cannot stall a reader.

## Principal modules

> [!NOTE]
> **Technical detail: module paths and exports.** Optional implementation detail; the table above states the behaviour.

<details>
<summary><strong>Show modules and exports</strong></summary>

| Path | Exports | Role |
| --- | --- | --- |
| `packages/docs-core/src/doc.js` | `assignBlockIds`, `blockPlainText`, `changedBlockIds`, `outline`, `parseDoc`, `parseDocHeader`, `parseDraftBlocks`, `statusLine` | `doc.md` → header, title, blocks; id carry-over. |
| `packages/docs-core/src/grammar.js` | `fencedLineMask`, `splitLines`, `trimBlankEnds`, `visibleLines`, `walkVisibleLines` | Shared journal/Docs grammar. |
| `packages/docs-core/src/anchor.js` | `CONTEXT_CHARS`, `findQuote`, `isMultiBlock`, `makeAnchor`, `quoteSelector`, `reanchor` | W3C TextQuote anchoring scoped to a block. |
| `packages/docs-core/src/review.js` | `INTENTS`, `INTENT_META`, `RESOLVING_DISPOSITIONS`, `REVIEW_VERSION`, `commentStatus`, `deriveDocState`, `emptyReview`, `mergeReviews`, `newCommentId`, `newReviewId`, `parseIndex`, `parseResponse`, `parseReview`, `reopenComment`, `serializeReview`, `submitDrafts` | `review.json` (user → agent) and `response.json` (agent → user). |
| `packages/docs-core/src/links.js` | `DOC_ID_RE`, `docHref`, `extractDocLinks`, `isDocHref`, `linkedFrom`, `parseDocHref`, `parseRoute`, `reviewSet` | `doc:` links and review-set traversal. |
| `packages/docs-core/src/readLoad.js` | `DEFAULT_CATCHUP_THRESHOLD`, `journalReadLoad` | Catch-up threshold measure. |
| `packages/docs-core/src/validate.js` | `DOCS_LIMITS`, `DocsDataError`, `docBodyByteLength`, `docsByteLength`, `validateDocText`, `validateIndexText`, `validateResponseText`, `validateReviewText` | Reader validation and size limits. |
| `packages/docs-core/src/index.js` | `DOCS_DIR`, `DOCS_INDEX`, `docPath`, `historyPath`, `responsePath`, `reviewPath` | Re-exports all modules plus the on-disk path helpers. |

</details>

> [!NOTE]
> **Technical detail: on-disk layout and id shapes.** Optional implementation detail.

<details>
<summary><strong>Show paths and identifier patterns</strong></summary>

```text
docs/index.json                       registry and task binding (optional gate: absent ⇒ Docs off)
docs/<doc-id>/doc.md                  rendered body
docs/<doc-id>/review.json             user comments and read state
docs/<doc-id>/response.json           publisher revisions and dispositions
docs/<doc-id>/history/r0007.md        revision snapshot (rev zero-padded to 4 digits)

doc id        d-[a-z0-9]{6,}          block id  b[1-9][0-9]*
comment id    c_[A-Za-z0-9_-]+        review id rv_[A-Za-z0-9_-]+
intents       approve | question | do-more | note
dispositions  answered | done | needs-you | declined
task ids in the index: positive integers without leading zeros
```

Limits: `docBytes` 256 KiB, `indexBytes` 1 MiB, `reviewBytes` 1 MiB, `reviewSetBytes` 2 MiB.

</details>

## Behavioural requirements

From the package's tests:

| Area | Requirement |
| --- | --- |
| Parsing | Reads header, title and anchored blocks; treats anchors/headings inside fences as literal; splits unanchored drafts; exposes the bold status line; puts unanchored content in `b0`; tolerates BOM and CRLF; parses quoted header attributes. |
| Change tracking | Flags only new and edited blocks; lists heading blocks; strips markdown for plain text; carries unique exact and similar ids without reusing retired ids; never carries an id across ambiguous duplicates. |
| Grammar | The fence mask matches the journal's; visible lines drop comments including multi-line ones; an unterminated comment with repeated open markers is stripped without rescanning. |
| Read load | Counts visible words only. |
| Anchoring | Captures quote, prefix and suffix; disambiguates repeated quotes by context; uses the stored offset, marking unresolved ties outdated; re-anchors same block → anywhere → outdated; anchors multi-block selections to start and end blocks. |
| Links | Parses `doc:` hrefs; extracts links in order without duplicates; walks the review set cycle-safely with a depth cap; round-trips hash routes. |
| Review merge | Unions comments from two devices by id; newer clock wins and the read revision takes the maximum; equal-clock tie-break is commutative and idempotent; serialises stably and parses defensively. |
| Derived state | A comment resolves when dispositioned and a reopen overrides older dispositions; lifecycle state derives from the files. |
| Validation | Validates index, review and response schemas and ignores unknown fields; rejects a negative anchor offset; refuses invalid required fields in each JSON format; validates stamp and title against the index entry; refuses oversize doc, index and review files. |
