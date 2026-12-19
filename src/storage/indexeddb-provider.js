/**
 * Browser IndexedDB provider — default for new visitors.
 *
 * Stores every markdown file as one IndexedDB record keyed by its path, in a
 * dedicated object store (`focus-planner` DB, `files` store) so it never
 * collides with the idb-keyval default store the FSA provider uses for
 * directory handles.
 *
 * This replaces the older localStorage-backed provider: IndexedDB is
 * asynchronous and has a far larger quota, so it comfortably holds hundreds of
 * task journals that would strain localStorage's ~5MB synchronous cap. The
 * user-facing name stays "Browser Storage" and the provider id stays
 * `local-storage` (see src/storage/storage.js PROVIDERS) so existing source
 * registries and the storage picker keep working unchanged.
 */
import { get, set, del, keys, clear, createStore } from 'idb-keyval'
import { docsManifest, isDocsSensitivePath, queueDocsRecords, readDocsFile } from '../../packages/folder-sync/src/docsCache.js'

import { parseTodos } from './fsa.js'
import { PLAN_FILE, COMPLETED_FILE } from '../config/branding.js'
import { scaffoldAgentsDoc } from '../config/agentsDoc.js'
import { scaffoldAgentGate } from '../config/agentGate.js'

// Dedicated DB + store so file records don't mix with idb-keyval's default
// keyval store (used elsewhere for FSA directory handles).
const filesStore = createStore('focus-planner', 'files')

const SCAFFOLD_PLAN = `## Today

| ID | 🎯 | Task | Priority | Added | Linked ID |
|---|---|------|----------|-------|-----------|

## Deferred

| ID | 🎯 | Task | Priority | Added | Wake | Linked ID |
|---|---|------|----------|-------|------|-----------|

## Priorities

`

const SCAFFOLD_COMPLETED = `# Completed Tasks
`

async function allPaths() {
  const ks = await keys(filesStore)
  return ks.map(String)
}

export class IndexedDbProvider {
  setDocsSource(sourceKey) { this.docsSourceKey = sourceKey }

  queueDocsRecords(records) { return queueDocsRecords(this.docsSourceKey, records) }

  folderName() { return 'Browser Storage' }

  async pick() { return true } // no-op
  async restore() { return true } // always ready

  async scaffold() {
    if ((await get(PLAN_FILE, filesStore)) === undefined) {
      await set(PLAN_FILE, SCAFFOLD_PLAN, filesStore)
    }
    if ((await get(COMPLETED_FILE, filesStore)) === undefined) {
      await set(COMPLETED_FILE, SCAFFOLD_COMPLETED, filesStore)
    }
    await scaffoldAgentsDoc((p) => this.read(p), (p, c) => this.write(p, c))
    await scaffoldAgentGate((p) => this.read(p), (p, c) => this.write(p, c))
  }

  async read(path, { signal } = {}) {
    if (signal?.aborted) throw signal.reason
    const content = isDocsSensitivePath(path)
      ? (this.docsSourceKey ? await readDocsFile(this.docsSourceKey, path) : null)
      : await get(path, filesStore)
    if (signal?.aborted) throw signal.reason
    return content ?? ''
  }

  async write(path, content) {
    if (isDocsSensitivePath(path)) throw new Error('Write Docs through the OneDrive review queue')
    await set(path, content, filesStore)
  }

  async remove(path) {
    if (isDocsSensitivePath(path)) throw new Error('Docs cannot be deleted through browser storage')
    await del(path, filesStore)
  }

  async getFiles() {
    // Build a tree from flat keys so the FileTree UI works
    const paths = (await this.listAllPaths()).sort()
    return buildTree(paths)
  }

  async checkJournal(taskId, { signal } = {}) {
    if (signal?.aborted) throw signal.reason
    const path = `journal/task-${taskId}.md`
    const journal = {
      exists: (await get(path, filesStore)) !== undefined,
      path,
    }
    if (signal?.aborted) throw signal.reason
    return journal
  }

  async maxJournalId() {
    let max = 0
    for (const path of await allPaths()) {
      const m = path.match(/^journal\/task-(\d+)\.md$/)
      if (m) max = Math.max(max, parseInt(m[1], 10))
    }
    return max
  }

  async journalIds() {
    const ids = new Set()
    for (const path of await allPaths()) {
      const m = path.match(/^journal\/task-(\d+)\.md$/)
      if (m) ids.add(parseInt(m[1], 10))
    }
    return ids
  }

  /** Flat list of all stored paths (for migration). */
  async listAllPaths() {
    return (await allPaths()).filter(name => !isDocsSensitivePath(name))
  }

  /** File names directly inside `dir`, or null when nothing is stored under it. */
  async listDir(dir) {
    const prefix = `${dir}/`
    const paths = isDocsSensitivePath(prefix)
      ? Object.keys((this.docsSourceKey && await docsManifest(this.docsSourceKey))?.files || {})
      : await allPaths()
    const names = paths
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'))
      .map((p) => p.slice(prefix.length))
    return names.length ? names : null
  }

  /** Wipe all stored files. */
  async clear() {
    await clear(filesStore)
  }

  /** Called when this source is removed from the registry. */
  async forget() {
    await this.clear()
  }
}

function buildTree(paths) {
  const root = []
  const dirs = new Map() // path -> children array
  dirs.set('', root)

  for (const path of paths) {
    const parts = path.split('/')
    let parentPath = ''
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i]
      const childPath = parentPath ? `${parentPath}/${p}` : p
      if (!dirs.has(childPath)) {
        const children = []
        dirs.get(parentPath).push({ name: p, type: 'directory', path: childPath, children })
        dirs.set(childPath, children)
      }
      parentPath = childPath
    }
    const fileName = parts[parts.length - 1]
    if (fileName.endsWith('.md')) {
      dirs.get(parentPath).push({ name: fileName, type: 'file', path })
    }
  }
  return root
}

export { parseTodos }
