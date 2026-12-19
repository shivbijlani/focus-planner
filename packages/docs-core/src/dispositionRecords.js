import { validateResponseText } from './validate.js'
import { recordDigest } from './reviewRecords.js'

const RECORD_NAME = /^disposition-record-([a-f0-9]{64})\.json$/
const PUBLICATION_NAME = /^publication-record-([a-f0-9]{64})\.json$/
const PUBLICATION_ID = /^[A-Za-z0-9:_-]{1,120}$/

function normalize(id, disposition) {
  const response = validateResponseText(JSON.stringify({
    version: 1,
    rev: disposition?.rev,
    revisions: [{ rev: disposition?.rev, at: '1970-01-01T00:00:00.000Z', summary: 'record' }],
    dispositions: { [id]: disposition },
  }))
  return response.dispositions[id]
}

export async function dispositionRecords(response, { publicationId = null, onlyRev = null } = {}) {
  if (publicationId !== null && (typeof publicationId !== 'string' || !PUBLICATION_ID.test(publicationId))) throw new Error('Invalid Docs publication ID')
  return Promise.all(Object.entries(response.dispositions).filter(([, disposition]) => onlyRev === null || disposition.rev === onlyRev).map(async ([id, disposition]) => {
    const content = `${JSON.stringify({ version: 1, id, disposition: normalize(id, disposition), ...(publicationId ? { publicationId } : {}) })}\n`
    return { name: `disposition-record-${await recordDigest(content)}.json`, content }
  }))
}

export async function publicationRecord(publicationId, rev, parentId = null) {
  if (typeof publicationId !== 'string' || !PUBLICATION_ID.test(publicationId) || !Number.isInteger(rev) || rev < 1
    || (parentId !== null && (typeof parentId !== 'string' || !PUBLICATION_ID.test(parentId)))) throw new Error('Invalid Docs publication')
  const content = `${JSON.stringify({ version: 1, publicationId, rev, parentId })}\n`
  return { name: `publication-record-${await recordDigest(content)}.json`, content }
}

export async function mergeDispositionRecords(response, records) {
  const merged = { ...response, dispositions: { ...response.dispositions } }
  const publications = new Map()
  for (const { name, content } of records.filter(record => isPublicationRecord(record.name))) {
    const match = PUBLICATION_NAME.exec(name)
    if (await recordDigest(content) !== match[1]) throw new Error(`Invalid Docs publication record: ${name}`)
    let parsed
    try { parsed = JSON.parse(content) } catch { throw new Error(`Invalid Docs publication record: ${name}`) }
    if (parsed?.version !== 1 || typeof parsed.publicationId !== 'string' || !PUBLICATION_ID.test(parsed.publicationId) || !Number.isInteger(parsed.rev) || parsed.rev < 1
      || (parsed.parentId !== null && (typeof parsed.parentId !== 'string' || !PUBLICATION_ID.test(parsed.parentId)))) {
      throw new Error(`Invalid Docs publication record: ${name}`)
    }
    const key = `${parsed.publicationId}:${parsed.rev}`
    if (publications.has(key) && publications.get(key) !== parsed.parentId) throw new Error(`Conflicting Docs publication record: ${name}`)
    publications.set(key, parsed.parentId)
  }
  const committed = new Set()
  for (const revision of response.revisions) {
    let rev = revision.rev
    let head = revision.op
    while (head && rev > 0 && rev <= response.rev) {
      const key = `${head}:${rev}`
      if (!publications.has(key) || committed.has(key)) break
      committed.add(key)
      head = publications.get(key)
      rev--
    }
  }
  for (const { name, content } of records.filter(record => !isPublicationRecord(record.name))) {
    const match = RECORD_NAME.exec(name)
    if (!match || await recordDigest(content) !== match[1]) throw new Error(`Invalid Docs disposition record: ${name}`)
    let parsed
    try { parsed = JSON.parse(content) } catch { throw new Error(`Invalid Docs disposition record: ${name}`) }
    if (!parsed || parsed.version !== 1 || typeof parsed.id !== 'string'
      || (parsed.publicationId !== undefined && (typeof parsed.publicationId !== 'string' || !PUBLICATION_ID.test(parsed.publicationId)))) throw new Error(`Invalid Docs disposition record: ${name}`)
    const disposition = normalize(parsed.id, parsed.disposition)
    if (disposition.rev > response.rev) continue
    if (parsed.publicationId && !committed.has(`${parsed.publicationId}:${disposition.rev}`)) {
      const key = `${parsed.publicationId}:${disposition.rev}`
      const earliest = Math.min(...response.revisions.map(revision => revision.rev))
      if (publications.has(key) && disposition.rev < earliest) {
        throw new Error(`Docs publication ancestry is unavailable for revision ${disposition.rev}; preserve the records and repair the history before continuing`)
      }
      continue
    }
    const previous = merged.dispositions[parsed.id]
    if (!previous || disposition.rev > previous.rev ||
      (disposition.rev === previous.rev && JSON.stringify(disposition) > JSON.stringify(previous))) {
      merged.dispositions[parsed.id] = disposition
    }
  }
  return merged
}

export function isDispositionRecord(name) {
  return RECORD_NAME.test(name)
}

export function isPublicationRecord(name) {
  return PUBLICATION_NAME.test(name)
}
