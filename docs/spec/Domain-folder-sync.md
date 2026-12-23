# Domain: folder-sync

`folder-sync` is the planner's browser-side sync substrate: a local-first API on the main thread, a service worker that drains queued writes and pulls remote changes, a record-level merge core for planner boards, and provider adapters for OneDrive, Google Drive, and a mock backend. It exists so the app can keep working offline while converging back to the same markdown files across devices. See [Architecture](Architecture), [Reliability](Reliability), and [Domain-storage](Domain-storage).

## Responsibility

The design rejects whole-file last-write-wins for planner boards. `packages/folder-sync/src/merge.js` says the merge unit is a *record* keyed by stable id, not the whole file, and that deletes are carried as tombstones so a stale replica cannot resurrect a row another device deleted. `packages/folder-sync/src/records.js` then turns that rule into an end-to-end reconcile: parse local and remote text through a codec, stamp local edits with logical clocks, merge per record, preserve sidecar metadata, and write the merged content plus sidecar back to whichever side changed. The service worker keeps that loop running even when the UI is backgrounded.

> [!NOTE]
> **Technical detail: concrete example** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

```js
export function mergeCollections(local = {}, remote = {}, opts = {}) {
  const { now = Date.now(), normalizeZeroClock = true } = opts
  ...
  return {
    records: mergedRecords,
    meta: mergedMeta,
    localChanged: !snapshotEqual(localSnap, { records: mergedRecords, meta: mergedMeta }),
    remoteChanged: !snapshotEqual(remoteSnap, { records: mergedRecords, meta: mergedMeta }),
  }
}
```


</details>
## Modules and exports

> [!NOTE]
> **Technical detail: concrete reference.** Optional implementation detail; the surrounding section states the product behavior.

<details>
<summary><strong>Show technical detail</strong></summary>

| Path | Exports from `spec-facts.json` | Role |
| --- | --- | --- |
| `packages/folder-sync/src/adapters/browserStorage.js` | `browserStorageAdapter` | Browser local-storage style adapter; default local store for consumers. |
| `packages/folder-sync/src/adapters/fsa.js` | `fsaAdapter` | File System Access API adapter. |
| `packages/folder-sync/src/auth/pkce.js` | `base64UrlEncode`, `generateCodeChallenge`, `generateCodeVerifier`, `generateState` | Shared OAuth PKCE helpers. |
| `packages/folder-sync/src/auth/tokenStore.js` | `clearTokens`, `getTokens`, `isExpired`, `setTokens` | IndexedDB-backed token store per provider. |
| `packages/folder-sync/src/codecs/mdTable.js` | `FRAME_ID`, `mdTableCodec`, `parse`, `serialize` | Planner-board codec: markdown tables plus preserved frame text. |
| `packages/folder-sync/src/engine.js` | `createSyncEngine`, `readAuthResponseParams`, `recentAutoReconnects`, `registerServiceWorker` | Main-thread consumer API, OAuth redirect handling (query `code` or fragment `access_token`), auto-reconnect with a redirect-loop guard, and SW registration helper. |
| `packages/folder-sync/src/idb.js` | `idbCompareAndSet`, `idbDel`, `idbEntries`, `idbGet`, `idbKeys`, `idbSet`, `openDB` | IndexedDB primitives and atomic snapshot commits shared by page and worker. |
| `packages/folder-sync/src/index.js` | `browserStorageAdapter`, `createSyncEngine`, `fsaAdapter`, `googleDriveProvider`, `mockProvider`, `oneDriveProvider`, `registerServiceWorker` | Public package surface. |
| `packages/folder-sync/src/merge.js` | `findAliveWithoutRecord`, `fingerprint`, `gcTombstones`, `isCollapse`, `mergeCollections`, `parseSidecar`, `reconcileExternal`, `serializeSidecar`, `stampDelete`, `stampLocalChanges`, `stampWrite` | Pure record-level conflict resolution. |
| `packages/folder-sync/src/mutcheck-meta-nodrop.mjs` | — | Mutation harness proving the phantom-meta guard is load-bearing. |
| `packages/folder-sync/src/providers/googleDrive.js` | `buildAuthUrl`, `completeAuth`, `googleDriveProvider` | Google Drive appDataFolder transport and OAuth 2.0 token-model (implicit) flow with silent `prompt=none` renewal. |
| `packages/folder-sync/src/providers/mock.js` | `mockProvider` | IndexedDB-only mock remote for offline tests. |
| `packages/folder-sync/src/providers/oneDrive.js` | `listFolderRecursive`, `oneDriveProvider` | OneDrive AppFolder transport with recursive pagination. |
| `packages/folder-sync/src/queue.js` | `dequeue`, `enqueue`, `has`, `peekAll` | Persistent dirty-file queue. |
| `packages/folder-sync/src/localReplica.js` | `commitLocalSnapshot`, `preserveLocalConflict`, `readAppliedContent`, `readLocalSnapshot`, `rememberAppliedContent`, `saveLocalReplica` | Durable device replica, explicit edit stamping, replay baseline, and preserved conflict copies. |
| `packages/folder-sync/src/recordCodecs.js` | `RECORD_CODECS` | Shared board-codec mapping for page and worker. |
| `packages/folder-sync/src/reconcile.js` | `filesToDeleteLocally`, `isConsumerVisibleMirrorPath`, `isMassDeletion`, `isValidRemotePath`, `mtimeKeysForProvider`, `planMirrorSync`, `planPlainPush`, `planRemoteRepairSeed`, `shouldPullRemote` | Pure decision logic for pushes, pulls, mirror repair, and deletion propagation. |
| `packages/folder-sync/src/records.js` | `frameHasStructure`, `framePriorityCount`, `isSidecarPath`, `preferPopulatedPriorityFrame`, `preferStructuredFrame`, `reconcileRecordsFile`, `sidecarPath`, `toCollection` | File-level reconcile around the merge core. |
| `packages/folder-sync/src/sw.js` | — | Background sync worker and record-codec dispatch. |

</details>

## Central mechanics

`packages/folder-sync/src/codecs/mdTable.js` preserves structure separately from rows. It parses each planner table row into an id-keyed record and stores everything else in a `FRAME_ID` record so headings, separators, blank lines, and the ordered Priorities list survive round-trips. `packages/folder-sync/src/records.js` explicitly overrides a merged frame when last-write-wins would otherwise pick an empty or structureless frame, or would keep a structured frame whose Priorities section lost all items. `packages/folder-sync/src/reconcile.js` carries the same bias toward preservation for plain files: first contact never overwrites pre-existing remote data, mirror replay only writes when active content diverges, and "mass deletion" means "remote probably partial or wiped" rather than "delete everything locally".

The engine and worker split responsibilities cleanly. `packages/folder-sync/src/engine.js` performs immediate local reads and writes, mirrors those writes into IndexedDB, enqueues names, handles OAuth redirects, and nudges the service worker. `packages/folder-sync/src/sw.js` lists the remote up front, uses record-level reconcile for `planner.md`, `planner-completed.md`, `focus-plan.md`, and `focus-plan-completed.md`, and falls back to plain-file push/pull rules for everything else. With several targets connected, each cycle first fans the shared dirty queue out to a per-provider pending list (`pending:<id>` in the meta store, ordered by `planProviderPush`: board files, then fresh edits, then other markdown, then everything else). It then pushes to every provider before pulling from any, so each target receives every edit and one target's large pull cannot delay another target's backup. Previously a single queue was dequeued by whichever provider synced first, so with OneDrive and Google Drive both connected, Google Drive received nothing. On true first contact (a provider with no tracked files and no `seeded:<id>` marker), the pending list is seeded with the whole local mirror, so a newly connected target gets a full backup under the usual first-contact rules. A per-provider push budget (60 s per cycle) with progress saved after every file lets a large seed resume across service-worker restarts, and a follow-up cycle is scheduled until it drains. Disconnect clears the provider's mtimes, pending list and seed marker. Provider modules keep OAuth and HTTP details transport-specific: `packages/folder-sync/src/providers/oneDrive.js` follows `@odata.nextLink` recursively, and `packages/folder-sync/src/providers/googleDrive.js` paginates `files.list` so overflow never disappears after the first page.

Google Drive authenticates differently from OneDrive. Google's token endpoint refuses the app's "Web application" OAuth client without its `client_secret`, even with PKCE (`invalid_request: client_secret is missing.`), and the static site has no backend to hold a secret. So `googleDrive.js` uses Google's browser-safe token model: `response_type=token` returns an access token (about 1 hour, no refresh token) in the redirect fragment, and the engine reads it with `readAuthResponseParams` and then strips the fragment. When the token expires, or Drive answers 401, the provider reports `reconnect-required` and keeps its token record. The engine's auto-reconnect then renews with a silent `prompt=none` redirect, using the stored account email as `login_hint`. That redirect returns straight to the app while the user is still signed in to Google. Auto-reconnect is deferred while a text field is focused, so it never navigates away mid-edit. It is also limited to one failed attempt per tab session and two attempts per provider in any 10 minutes, so a sign-in that keeps "succeeding" with tokens the API then rejects can never become a redirect loop. If silent renewal needs interaction (`#error=interaction_required`), the target shows "Sign in again" and a click runs the interactive flow. The OAuth client must list the app origin under Authorized JavaScript origins and the exact `origin + pathname` (`https://plannermd.com/`, `http://localhost:5173/`) under Authorized redirect URIs.

## Behavioural requirements from tests

The domain's behavioural spec comes from `packages/folder-sync/src/codecs/mdTable.test.js`, `packages/folder-sync/src/diagnosticVolume.test.js`, `packages/folder-sync/src/engine.authParams.test.js`, `packages/folder-sync/src/merge.test.js`, `packages/folder-sync/src/providerPush.test.js`, `packages/folder-sync/src/providers/googleDrive.auth.test.js`, `packages/folder-sync/src/providers/oneDrive.pagination.test.js`, `packages/folder-sync/src/reconcile.test.js`, and `packages/folder-sync/src/records.test.js`.

- `mergeCollections` keeps add/add rows from both sides, lets newer edits win, lets deletes beat equal-clock live writes, breaks live/live ties deterministically by content, and reports no change when both snapshots already agree.
- An alive sidecar entry with no parsed row must never win as `undefined` content. The merge treats that side as unusable record content, preserving crash resistance and logging `phantom-meta-preserved` when only metadata survives.
- The implicit zero-clock sentinel is temporary. A remote row that arrived without metadata may lose *this* merge at clock `0`, but `packages/folder-sync/src/merge.test.js` requires that sentinel not be frozen into durable sidecar state.
- Record reconcile preserves planner shape. `packages/folder-sync/src/records.test.js` requires first push to create remote content and sidecar, concurrent edits to different rows to survive together, stale local emptiness not to strip section headings, and a structured-but-empty Priorities frame not to wipe the list.
- `packages/folder-sync/src/reconcile.test.js` requires first-contact pushes to avoid destructive overwrite: untracked local deletes do not remove pre-existing remote files, untracked local content does not overwrite an existing remote file, but tracked files do update or delete normally.
- Remote deletions propagate locally only when safe: sidecars and record-level files are excluded, pending local changes block deletion, candidates are deduplicated, and a fresh provider connect never deletes local-only files.
- `packages/folder-sync/src/providers/oneDrive.pagination.test.js` requires recursive listing to follow pagination and to treat a missing app folder as `[]`, not as a fatal error.
- `packages/folder-sync/src/providers/googleDrive.auth.test.js` requires Google sign-in to request `response_type=token` (never an auth code or refresh token), to renew with `prompt=none` plus the remembered `login_hint`, to ignore responses whose `state` is not its own, to surface a refused silent renewal as an error, and to map token expiry and Drive 401s to `reconnect-required` without calling Google or discarding the record. `packages/folder-sync/src/engine.authParams.test.js` requires auth responses to be read from the query (`code`) or fragment (`access_token`/`error`) only when `state` is present, and the loop guard to count only attempts from the last 10 minutes.
- `packages/folder-sync/src/providerPush.test.js` requires every provider to receive each queued edit, per-provider pending names to carry over and dedupe, a first-contact seed ordered board files first, then edits, then other markdown, then other files, sidecars and unsyncable names to be dropped, and disconnect cleanup to select only that provider's mtime, pending and seed keys.
- `packages/folder-sync/src/diagnosticVolume.test.js` requires summary diagnostics instead of one event per unchanged mirror file or per first-contact skip.

## Backup status

The UI reports a connected but not-yet-checked target as pending, not backed up. A
cycle remains in progress while either its per-provider pending list or the shared
queue contains work, including changes just pulled from another target. Settings
shows the pending count returned at the end of each cycle. A queued plain file
whose cached bytes match the SHA-256 last stored on a provider is already backed
up there. It is dropped from that provider's pending list and count (#875), so
pulled files fanned out for other targets, and files re-imported on reload, no
longer show as hundreds pending or upload again.
Cloud requests carry a 30-second abort deadline that also covers reading their
response bodies. A stalled request therefore surfaces an error instead of holding
the worker's in-flight sync indefinitely. Unfinished pending files remain queued
for a later retry; a timeout is never interpreted as an empty cloud or a deletion.
The pull phase skips files just deleted by the push phase and files with pending
local edits or deletions. In particular, when bulk deletion exceeds the push
budget, unprocessed tombstones must survive until the next cycle, not be replaced
by their still-existing cloud copies.
Budget-limited batches also schedule an immediate continuation in the worker and
the open app. Registering Background Sync alone is insufficient: browsers can
defer that event even after registration succeeds. The durable registration
remains a fallback if the worker is terminated. Completed or failed cycles do
not trigger the app's immediate continuation.
Cold restores also use a 60-second pull budget with saved per-file progress, so a
large backup can be restored across worker events instead of relying on one
unbounded download cycle. A budget-limited pull skips deletion reconciliation
until a complete pass and continues to report syncing.

## Incremental backup (#789)

A normal open, reload, focus or idle cycle does no full scan. It pushes the
dirty queue and asks the cloud whether anything changed. OneDrive answers
through its delta feed, using a link saved from the previous complete pass.
If nothing changed except this device's own last writes, matched by name and
exact modified time, the stored manifest of the last full listing stands in
for the listing. Such a cycle downloads nothing, reconciles no deletions, and
does not switch the UI to "Backing up". A full listing runs on first connect,
after reset or a provider switch (no manifest), when the manifest is corrupt
or older than 6 hours, when the link expires, after an incomplete or partly
failed pass, or when the probe reports a change. Google Drive has no probe
yet, so it lists every cycle.

The listing carries each file's content hash (OneDrive quickXorHash, or SHA-1
or SHA-256 where reported). An upload or download is skipped when the hash
matches the local bytes. Hash matches also backfill the checksums that older
builds never stored. Folders are listed six at a time and downloads run six
at a time. Path segments starting with `.` (tool output such as
`.playwright-mcp/`) are outside sync: never listed, pulled, pushed or deleted.
Board sidecars are uploaded only when their entries change.

A cloud error that concerns the cloud rather than one file (auth, 429,
5xx, timeout or network) ends that provider's cycle. The provider then backs
off, honouring Retry-After or doubling from 5 seconds up to 5 minutes, and
"Sync now" bypasses the wait. A 4xx error about one file moves that file to the
back of the list so the rest still back up. After three failures the file is
reported by name as stuck. Status shows live progress ("Uploading 12 of 40"),
files waiting, the next retry, and the time of the last complete backup.
Queued files whose bytes match the last listing's hash are dropped before they
are counted, so a reload does not show hundreds of unchanged files waiting.

Settings always shows one line about the last sync check: how long it took,
what the delta probe returned, whether a full listing ran and why, the files
moved, and the sync worker's version. It does not depend on Diagnostics. A
browser re-checks a service worker only on navigations inside its scope, and
nothing navigates into `/folder-sync/`. So the app asks for a worker update on
every load, and the worker stamps its version on every status message. When
that version differs from the page's build, the page forces an update and
Settings says the worker is out of date until the new one reports.

A queued file that was synced before and has since disappeared from the cloud
was deleted there after it was queued. It is not re-uploaded unless its local
bytes differ from the checksum of the last sync. Legacy alternate boards are
never created in a cloud that lacks them. Board sidecars carry `minClient`, the
sync level of the client that wrote them. A client below that level refuses to
sync and asks the user to reload. Raising the level therefore fences off
earlier builds, starting with this one. Builds older than the fence never read
it and stop only when their window reloads.

## Browser reset and cleanup

The sidebar shows the canonical board, a Journal folder, the completed archive,
and a link to Docs. Journal lists the journals and supporting documents for
tasks on the active board (Today and Deferred). Other task journals are in a
collapsed **Completed journals** group. The list uses filenames only; a journal
is read when opened. Journal links still work. Users are not expected to clean
up files: alternate boards are not created, remote deletions propagate, and
unchanged files are not re-uploaded.

Recovery tools are not part of normal Settings. Opening the app with `?support`
adds **Clean up & reset** to Settings, with **Show technical files**, cleanup
candidates, and **Reset & sign out**.

Root `planner-*.md` files other than `planner-completed.md` are legacy alternate
boards, not additional task boards. The Planner editor can open them read-only
and its normal write API rejects edits or creation at those paths (#875).
Backup and restore still preserve existing files at their original paths,
including alternate boards. Hiding them does not remove them from backup or
make them cleanup candidates.

Browser Storage cleanup lists recognized Playwright output, named browser
snapshots, and old `.bak`/`.backup` copies. Nothing is selected automatically.
The user downloads an exact-content recovery archive before confirming deletion.
Deletions use the normal sync path and therefore reach connected backups.
Conflict copies, Docs, metadata, and live task journals are not bulk-cleanup
candidates. A backup copy can contain unique edits, so naming is a review aid,
not proof that its contents are redundant.

**Reset & sign out** is a support-route Settings button with one short in-app
confirmation about losing local-only data and keeping cloud backups. Reset,
cleanup deletion and the standalone `reset.html` page never use a native
`confirm()`, which embedded and automated browsers can suppress or auto-cancel
(#875). After confirmation, a lightweight
reset runner replaces the active app engine and shows progress, not another form
or checklist. The sync worker refuses
reset while another same-origin app window is open, stops accepting work, and
acknowledges only after its current cycle settles. Only then is it unregistered
and the browser's files, sync replicas, tokens, queue, folder handles, and scoped
preferences cleared. Reset never calls remote deletion APIs or deletes files in
a connected local folder. Google and Microsoft sessions outside Planner remain
signed in. A persistent reset marker prevents Planner or Docs from mounting
during an incomplete reset; the reset page supports retry and surfaces failures.
If legacy file copies fill localStorage so completely that the marker cannot be
written, reset first stops the worker and checks again for other app windows.
Only after that acknowledgement does it free planner-owned localStorage and
write the marker. A refusal to stop backup leaves the legacy files untouched.

Reset leaves Planner signed out of every provider and never reconnects on its
own. This lets the user clean a stale cloud folder before signing in. After
reset, signing in restores the existing remote contents, including clutter
that was not deleted from that backup. Finish syncing cleanup deletions before
resetting. Clearing a browser is not a way to clean the cloud.

## Failure modes

This domain treats silent data loss as the primary enemy. The failure modes named in code are: a stale device resurrects a deleted board row; an empty load is misread as a whole-board delete; an alive sidecar row with no parsed content crashes fingerprinting; a newly connected provider clobbers cloud data it has never seen; pagination hides journals in subfolders; and a poison filename blocks the queue forever because the remote rejects it. The consistent mitigation is to preserve evidence, prefer non-destructive interpretations, and keep the decision logic pure enough that the test suite can pin each branch directly.

## Multi-provider safety

The device's durable IndexedDB replica is independent of either cloud. Before the engine can nudge the worker or replay its cache, `initLocal()` imports existing active-store files. Startup imports merge board rows without inferring deletions from absent rows. An empty or scaffolded provider therefore contributes no deletion: the device retains its rows and exports the merged board back to that provider. Missing remote files are repaired even when a previous worker already marked that provider seeded, except plain files this device already synced with that provider: their absence means they were deleted remotely, so `planRemoteRepairSeed` leaves them to pull-side deletion instead of re-uploading the cached copy (#875). If every tracked plain file is missing at once, the remote is treated as wiped and the full replica is repaired. With one provider, the pull tombstones the cached copy and the engine removes it from the active store, immediately or on the next load. With several providers, absence from one cloud is not treated as a deletion, because propagating it would delete the copy another cloud still holds. The cached copy stays local but is not copied back into the provider that lost it, and a local edit to that file is still uploaded. Once a file this device synced is absent from every connected provider, after each one has been listed successfully, it was deleted everywhere. The worker tombstones the cached copy so it leaves the sidebar, subject to the same pending-edit and mass-deletion guards.

Deliberate board saves/deletes stamp row clocks and tombstones immediately, atomically with the cached markdown and sidecar. Explicit edit clocks advance beyond observed clocks even when the device's wall clock is behind. The worker merges those records, not a deletion inferred from a missing cached file. The empty-board safeguard excludes the structural `__frame__` record; a frame alone is not a populated board. A real clear-to-zero is still supported because the page has already recorded its explicit tombstones.

Page and worker commits use IndexedDB compare-and-set transactions over both board content and sidecar. If a user saves while a cloud read is in flight, the worker retries against the newer local snapshot before exporting. Rows or files learned from one provider are queued for every other provider and trigger a follow-up cycle; no additional user edit is required for convergence.

Read/auth/network errors and malformed sidecars abort reconciliation and surface an error, rather than being interpreted as an empty provider. The engine remembers the content last applied to the active store. An untouched active copy receives missed remote updates; a copy that differs from that baseline is an external edit/recovery and is imported instead of overwritten. Non-board files remain whole-file documents, not row-level collections. When differing versions must be replaced, sync preserves a deterministic copy under `sync-conflicts/` and backs that copy up too. Startup board rows suppressed by existing tombstones are also archived rather than silently discarded. This avoids losing either journal version; it does not attempt to merge arbitrary prose.

Regression coverage includes the actual worker with OneDrive and Google Drive adapters simulated over separate stores, real IndexedDB transactions, 153-row boards in both provider orders, completed tasks and journals, empty already-seeded targets, scaffolded/missing content with surviving metadata, deliberate deletions, independently stale replicas, edits during remote reads, journal conflicts, and provider read failures. These scenarios live in `sw.multiProvider.test.js`, `localReplica.test.js`, `engine.lane.test.js`, and `records.test.js`.
