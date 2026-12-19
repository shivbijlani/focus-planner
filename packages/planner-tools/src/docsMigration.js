// Explicit, backup-first migration for legacy Docs reviews in the app folder.
import { createHash } from 'node:crypto'
import { reviewRecords, dispositionRecords, validateResponseText } from '../../docs-core/src/index.js'
import { ToolError, requireValue } from './errors.js'
import { APPROOT, GRAPH } from './plan.js'
import { encodePath } from './paths.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const MAX_BACKUP_BYTES = 35 * 1024 * 1024
const REVIEW = /^docs\/d-[a-z0-9]{6,40}\/review\.json$/
const RESPONSE = /^docs\/d-[a-z0-9]{6,40}\/response\.json$/

export async function backupAndImportDocs({ backupId, getAccessToken, fetchImpl = fetch }) {
  requireValue(typeof backupId === 'string' && /^\d{8}T\d{6}Z-[a-z0-9-]{1,32}$/.test(backupId),
    'backupId must be a UTC timestamp and label, e.g. 20261218T120000Z-task609.')
  const backupPath = `docs-backup-${backupId}.sync.json`
  const urlFor = name => `${APPROOT}:/${encodePath(name)}`

  async function graph(url, init = {}) {
    const token = await getAccessToken()
    if (!token) throw new ToolError('AUTH_REQUIRED', 'Sign in with --device-code or supply a runtime token.')
    const response = await fetchImpl(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } })
    if (!response.ok && response.status !== 404 && response.status !== 409 && response.status !== 412) {
      throw new ToolError('ONEDRIVE_ERROR', `OneDrive returned HTTP ${response.status}.`)
    }
    return response
  }

  async function read(name) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const meta = await graph(urlFor(name))
      if (meta.status === 404) return null
      if (!meta.ok) throw new ToolError('ONEDRIVE_ERROR', `Cannot read ${name}: HTTP ${meta.status}.`)
      const item = await meta.json()
      if (!item.id || !item.eTag || typeof item['@microsoft.graph.downloadUrl'] !== 'string') {
        throw new ToolError('INVALID_RESPONSE', `Missing versioned metadata for ${name}.`)
      }
      const content = await fetchImpl(item['@microsoft.graph.downloadUrl'], { cache: 'no-store' })
      if (!content.ok) throw new ToolError('ONEDRIVE_ERROR', `Cannot download ${name}: HTTP ${content.status}.`)
      const bytes = Buffer.from(await content.arrayBuffer())
      const check = await graph(`${urlFor(name)}?$select=id,eTag`)
      if (!check.ok) continue
      const current = await check.json()
      if (current.id === item.id && current.eTag === item.eTag) return { bytes, id: item.id, etag: item.eTag }
    }
    throw new ToolError('CONCURRENT_UPDATE', `${name} changed during backup; retry.`)
  }

  async function scan(dir = 'docs') {
    let url = `${urlFor(dir)}:/children?$select=id,name,folder,file,eTag&$top=999`
    const entries = []
    while (url) {
      const response = await graph(url)
      if (!response.ok) throw new ToolError('ONEDRIVE_ERROR', `Cannot list ${dir}: HTTP ${response.status}.`)
      const page = await response.json()
      if (!Array.isArray(page.value)) throw new ToolError('INVALID_RESPONSE', `Invalid listing for ${dir}.`)
      for (const item of page.value) {
        if (typeof item.name !== 'string' || !item.name || /[\\/]/.test(item.name) || ['.', '..'].includes(item.name)) {
          throw new ToolError('INVALID_RESPONSE', `Invalid filename in ${dir}.`)
        }
        const name = `${dir}/${item.name}`
        if (item.folder) {
          entries.push({ name, folder: true }, ...await scan(name))
        }
        else if (item.file && item.id && item.eTag) entries.push({ name, id: item.id, etag: item.eTag })
        else throw new ToolError('INVALID_RESPONSE', `Invalid file metadata for ${name}.`)
      }
      url = page['@odata.nextLink'] || null
      if (url && !url.startsWith(`${GRAPH}/`)) throw new ToolError('INVALID_RESPONSE', 'Invalid listing continuation URL.')
    }
    return entries.sort((a, b) => a.name.localeCompare(b.name))
  }

  async function create(name, bytes) {
    if (!bytes.length || bytes.length > MAX_BACKUP_BYTES) throw new ToolError('INVALID_INPUT', 'Backup or record is empty or too large.')
    const session = await graph(`${urlFor(name)}:/createUploadSession`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }),
    })
    if (session.status === 409 || session.status === 412) return
    if (!session.ok) throw new ToolError('ONEDRIVE_ERROR', `Cannot create ${name}: HTTP ${session.status}.`)
    const { uploadUrl } = await session.json()
    let parsed
    try { parsed = new URL(uploadUrl) } catch { throw new ToolError('INVALID_RESPONSE', 'Invalid upload URL.') }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new ToolError('INVALID_RESPONSE', 'Invalid upload URL.')
    const upload = await fetchImpl(uploadUrl, {
      method: 'PUT', headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` }, body: bytes,
    })
    if (![200, 201, 409, 412].includes(upload.status)) throw new ToolError('ONEDRIVE_ERROR', `Cannot upload ${name}: HTTP ${upload.status}.`)
  }

  function verifyBackup(bytes) {
    let backup
    try { backup = JSON.parse(bytes.toString('utf8')) } catch { throw new ToolError('DOCS_DATA', 'Existing Docs backup is invalid.') }
    if (backup?.version !== 1 || backup.backupId !== backupId || !Array.isArray(backup.files) || !Array.isArray(backup.directories)
      || backup.directories.some(name => typeof name !== 'string' || !name.startsWith('docs/'))) {
      throw new ToolError('DOCS_DATA', 'Existing Docs backup has an invalid manifest.')
    }
    const names = new Set()
    for (const file of backup.files) {
      if (typeof file.name !== 'string' || !file.name.startsWith('docs/') || names.has(file.name)
        || typeof file.data !== 'string' || typeof file.sha256 !== 'string'
        || digest(Buffer.from(file.data, 'base64')) !== file.sha256) {
        throw new ToolError('DOCS_DATA', 'Existing Docs backup failed verification.')
      }
      names.add(file.name)
    }
    if (!names.has('docs/index.json')) throw new ToolError('DOCS_DATA', 'Existing Docs backup does not include docs/index.json.')
    return backup
  }

  let saved = await read(backupPath)
  if (!saved) {
    const before = await scan()
    const files = []
    for (const item of before.filter(entry => !entry.folder)) {
      const data = await read(item.name)
      if (!data || data.id !== item.id || data.etag !== item.etag) throw new ToolError('CONCURRENT_UPDATE', `${item.name} changed during backup; retry.`)
      files.push({ name: item.name, sha256: digest(data.bytes), data: data.bytes.toString('base64') })
    }
    if (JSON.stringify(before) !== JSON.stringify(await scan())) throw new ToolError('CONCURRENT_UPDATE', 'Docs changed during backup; retry.')
    const directories = before.filter(entry => entry.folder).map(entry => entry.name)
    const bytes = Buffer.from(`${JSON.stringify({ version: 1, backupId, directories, files })}\n`, 'utf8')
    await create(backupPath, bytes)
    saved = await read(backupPath)
    if (!saved || !saved.bytes.equals(bytes)) throw new ToolError('CONCURRENT_UPDATE', 'Backup differs from the intended snapshot; choose a new backupId.')
  }
  const backup = verifyBackup(saved.bytes)
  const current = await scan()
  let imported = 0
  for (const item of current.filter(file => !file.folder && (REVIEW.test(file.name) || RESPONSE.test(file.name)))) {
    const source = await read(item.name)
    if (!source) throw new ToolError('CONCURRENT_UPDATE', `${item.name} disappeared during import.`)
    const text = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes)
    const records = REVIEW.test(item.name) ? await reviewRecords(text) : await dispositionRecords(validateResponseText(text))
    for (const record of records) {
      const name = `${item.name.slice(0, item.name.lastIndexOf('/') + 1)}${record.name}`
      const bytes = Buffer.from(record.content, 'utf8')
      await create(name, bytes)
      const stored = await read(name)
      if (!stored || !stored.bytes.equals(bytes)) throw new ToolError('DOCS_DATA', `Record verification failed for ${name}.`)
      imported++
    }
  }
  return { backup: backupPath, filesBackedUp: backup.files.length, recordsVerified: imported }
}
