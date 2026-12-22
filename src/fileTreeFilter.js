import { PLAN_FILE, COMPLETED_FILE } from './config/branding.js'
import { cleanupCategory } from './storage/fileCleanup.js'

const JOURNAL_DIR = 'journal'
const TASK_DOCUMENT_RE = /^task-(\d+)(?:-[^/]+)?\.md$/i

/** Curate the sidebar from file metadata, without opening any journals. */
export function filterPlannerTree(items, activeTaskIds) {
  const root = items || []
  const board = root.find(item => item.type === 'file' && item.path === PLAN_FILE)
  const completed = root.find(item => item.type === 'file' && item.path === COMPLETED_FILE)
  const journal = root.find(item => item.type === 'directory' && item.path === JOURNAL_DIR)
  const out = board ? [board] : []
  if (journal) {
    const children = (journal.children || []).filter(item => {
      if (item.type !== 'file') return false
      const match = TASK_DOCUMENT_RE.exec(item.name)
      return match && activeTaskIds.has(match[1]) && cleanupCategory(item.path) === null
    })
    if (children.length) {
      out.push({ ...journal, children })
    }
  }
  if (completed) out.push(completed)
  return out
}

export const DOCS_DIR = 'docs'

/**
 * The top-level `docs/` folder belongs to the Docs app, even when the planner
 * sidebar shows technical files. Apply to the active provider's tree.
 */
export function hideDocsFolder(items) {
  if (!Array.isArray(items)) return items
  return items.filter((item) => !(item?.type === 'directory' && item.name === DOCS_DIR && (item.path || item.name) === DOCS_DIR))
}

export const AGENT_METADATA_DIR = 'agent-metadata'

/**
 * Remove the top-level `agent-metadata/` folder (per-device files the Overnight Agent publishes
 * for the 🤖 session link, docs/spec/Domain-agent-metadata.md). Machine files, never edited by
 * hand, so the sidebar must look exactly as it did before an agent published one.
 */
export function hideAgentMetadataFolder(items) {
  if (!Array.isArray(items)) return items
  return items.filter((item) => !(item?.type === 'directory' && item.name === AGENT_METADATA_DIR && (item.path || item.name) === AGENT_METADATA_DIR))
}
