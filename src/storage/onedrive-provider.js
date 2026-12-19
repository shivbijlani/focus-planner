/**
 * OneDrive provider — Microsoft Graph API + PKCE OAuth2.
 * Uses the special App Folder (Files.ReadWrite.AppFolder scope) so all access
 * is sandboxed to /Apps/<AAD app display name>/ with no broad file permissions.
 */
import { PLAN_FILE, COMPLETED_FILE } from '../config/branding.js'
import { scaffoldAgentsDoc } from '../config/agentsDoc.js'
import { scaffoldAgentGate } from '../config/agentGate.js'
import { uploadCreateOnly } from '../../packages/folder-sync/src/providers/oneDrive.js'

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0'
const AUTH_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
const TOKEN_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'

// Azure SPA app — registered 2026-05-05. The AAD app's display name controls
// the OneDrive folder path (`/Apps/<display name>/`); keep them in sync.
const CLIENT_ID = '4f22242f-c9a7-4a61-9208-8ca0e5ef8697'
const SCOPES = 'Files.ReadWrite.AppFolder offline_access'

// All files live directly under the app folder root
const APPROOT = `${GRAPH_BASE}/me/drive/special/approot`

export class OneDriveProvider {
  constructor() {
    this._token = null
    this._refreshToken = null
    this._expiresAt = null
    this._loadTokens()
  }

  folderName() { return 'OneDrive (App Folder)' }

  /** Called on user button click — initiates PKCE redirect */
  async pick() {
    await this._startPKCE()
    return null
  }

  /**
   * Called on app startup. If we have valid tokens → ready.
   * If URL has ?code= → complete token exchange.
   */
  async restore() {
    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    const state = params.get('state')
    const error = params.get('error')

    if (error) {
      console.error('OneDrive OAuth error:', error)
      return null
    }

    if (code && state) {
      const ok = await this._exchangeCode(code, state)
      if (ok) {
        window.history.replaceState({}, '', window.location.pathname)
        return true
      }
      return null
    }

    if (this._isTokenValid()) return true
    if (this._refreshToken) {
      const ok = await this._refreshAccessToken()
      return ok ? true : null
    }
    return null
  }

  async scaffold() {
    const files = [
      [PLAN_FILE, `## Today\n\n| ID | 🎯 | Task | Priority | Added | Linked ID |\n|---|---|------|----------|-------|----------|\n\n## Deferred\n\n| ID | 🎯 | Task | Priority | Added | Wake | Linked ID |\n|---|---|------|----------|-------|------|----------|\n\n## Priorities\n\n`],
      [COMPLETED_FILE, '# Completed Tasks\n'],
    ]
    for (const [name, content] of files) {
      const existing = await this.read(name)
      if (!existing) await this.write(name, content)
    }
    await scaffoldAgentsDoc((p) => this.read(p), (p, c) => this.write(p, c))
    await scaffoldAgentGate((p) => this.read(p), (p, c) => this.write(p, c))
  }

  async read(path, { signal } = {}) {
    await this._ensureToken({ signal })
    const url = `${APPROOT}:/${path}:/content`
    // `cache: 'no-store'` is required for read-your-writes: Graph's :/content
    // endpoint redirects to a cacheable CDN URL, so a default fetch can serve a
    // stale body immediately after a write. The board re-reads its provider
    // right after writing (link/mark handlers -> applyOp), so a cached read
    // left the board showing stale content until a full page reload (#411).
    const res = await fetch(url, { headers: this._authHeader(), cache: 'no-store', signal })
    if (res.status === 404) return ''
    if (!res.ok) throw new Error(`OneDrive read failed: ${res.status}`)
    return res.text()
  }

  /**
   * Read a file together with its eTag, for optimistic-concurrency writes
   * (`write(path, content, { ifMatch: etag })`). Returns { content: '', etag: null }
   * for a missing file, so the caller can create it with `ifNoneMatch: '*'`.
   */
  async readWithEtag(path) {
    await this._ensureToken()
    const res = await fetch(`${APPROOT}:/${path}?$select=eTag,@microsoft.graph.downloadUrl`, {
      headers: this._authHeader(), cache: 'no-store',
    })
    if (res.status === 404) return { content: '', etag: null }
    if (!res.ok) throw new Error(`OneDrive read failed: ${res.status}`)
    const meta = await res.json()
    const url = meta['@microsoft.graph.downloadUrl']
    const body = url ? await fetch(url, { cache: 'no-store' }) : null
    if (body && !body.ok) throw new Error(`OneDrive read failed: ${body.status}`)
    return { content: body ? await body.text() : '', etag: meta.eTag ?? null }
  }

  async write(path, content, opts = {}) {
    await this._ensureToken()
    // For subdirectory paths (e.g. journal/task-1.md), ensure the subdir exists
    const parts = path.split('/')
    if (parts.length > 1) {
      await this._ensureSubfolder(parts.slice(0, -1).join('/'))
    }
    if (/^docs\/d-[a-z0-9]{6,40}\/(?:review|disposition|publication)-record-[a-f0-9]{64}\.json$/.test(path)) {
      const result = await uploadCreateOnly(this._token, path, content)
      if (result.conflict && await this.read(path) !== content) throw new Error(`Docs record conflict at ${path}`)
      return result
    }
    const url = `${APPROOT}:/${path}:/content`
    const headers = { ...this._authHeader(), 'Content-Type': 'text/plain; charset=utf-8' }
    // Optimistic-concurrency preconditions — stop stale devices from
    // overwriting newer cloud content. Graph honors If-Match (update)
    // and If-None-Match (create-only) on driveItem content PUTs.
    if (opts.ifMatch) headers['If-Match'] = opts.ifMatch
    if (opts.ifNoneMatch) headers['If-None-Match'] = opts.ifNoneMatch
    const res = await fetch(url, { method: 'PUT', headers, body: content })
    if (res.status === 412 || res.status === 409) {
      const err = new Error(`OneDrive write conflict: ${res.status}`)
      err.conflict = true
      throw err
    }
    if (!res.ok) throw new Error(`OneDrive write failed: ${res.status}`)
    try {
      const data = await res.json()
      return { etag: data.eTag ?? data.cTag ?? null, mtime: data.lastModifiedDateTime ?? null }
    } catch {
      return {}
    }
  }

  async remove(path) {
    await this._ensureToken()
    const url = `${APPROOT}:/${path}`
    const res = await fetch(url, { method: 'DELETE', headers: this._authHeader() })
    if (res.status !== 204 && res.status !== 404) {
      throw new Error(`OneDrive delete failed: ${res.status}`)
    }
  }

  async getFiles() {
    await this._ensureToken()
    return this._listRecursive('')
  }

  async listFlat() {
    await this._ensureToken()
    return this._listFlatRecursive('')
  }

  async _listFlatRecursive(subPath, prefix = '') {
    const url = subPath
      ? `${APPROOT}:/${subPath}:/children?$select=name,lastModifiedDateTime,eTag,folder`
      : `${APPROOT}/children?$select=name,lastModifiedDateTime,eTag,folder`
    const value = await this._listAllChildren(url)
    const entries = []
    for (const item of value) {
      const name = item.name
      const path = prefix ? `${prefix}/${name}` : name
      if (item.folder) {
        const children = await this._listFlatRecursive(subPath ? `${subPath}/${name}` : name, path)
        entries.push(...children)
      } else if (name.endsWith('.md')) {
        entries.push({ path, mtime: item.lastModifiedDateTime, etag: item.eTag })
      }
    }
    return entries
  }

  async checkJournal(taskId, { signal } = {}) {
    await this._ensureToken({ signal })
    const path = `journal/task-${taskId}.md`
    // Check item metadata rather than content: a journal that exists but is
    // empty must still be reported as present (read() returns '' for both a
    // 404 and an empty file, so it can't distinguish them).
    const url = `${APPROOT}:/${path}`
    const res = await fetch(url, { headers: this._authHeader(), signal })
    if (res.status === 404) return { exists: false, path }
    if (!res.ok) throw new Error(`OneDrive journal check failed: ${res.status}`)
    return { exists: true, path }
  }

  async maxJournalId() {
    await this._ensureToken()
    try {
      const value = await this._listAllChildren(`${APPROOT}:/journal:/children`)
      let max = 0
      for (const item of value) {
        const m = item.name.match(/^task-(\d+)\.md$/)
        if (m) max = Math.max(max, parseInt(m[1], 10))
      }
      return max
    } catch { return 0 }
  }

  async journalIds() {
    await this._ensureToken()
    const ids = new Set()
    try {
      const value = await this._listAllChildren(`${APPROOT}:/journal:/children`)
      for (const item of value) {
        const m = item.name.match(/^task-(\d+)\.md$/)
        if (m) ids.add(parseInt(m[1], 10))
      }
    } catch { /* ignore */ }
    return ids
  }

  /** File names directly inside `dir`, or null when the folder does not exist. Throws on 429. */
  async listDir(dir) {
    await this._ensureToken()
    const names = []
    let next = `${APPROOT}:/${dir}:/children?$select=name,file`
    let first = true
    while (next) {
      const res = await fetch(next, { headers: this._authHeader() })
      if (first && res.status === 404) return null
      if (!res.ok) throw Object.assign(new Error(`OneDrive list failed: ${res.status}`), { status: res.status, headers: res.headers })
      const data = await res.json()
      for (const item of data.value ?? []) if (item.file) names.push(item.name)
      next = data['@odata.nextLink'] ?? null
      first = false
    }
    return names
  }

  // ── Private helpers ──────────────────────────────────

  /**
   * List all children of a Graph folder URL, following @odata.nextLink so
   * folders with more than one page are fully enumerated. Graph defaults to
   * 200 items per page; without paging, journals silently disappear from
   * listings once a folder crosses that limit — and a reload never recovers
   * them, because every reload re-fetches only the first page.
   */
  async _listAllChildren(url) {
    const items = []
    let next = url
    while (next) {
      const res = await fetch(next, { headers: this._authHeader() })
      if (!res.ok) break
      const data = await res.json()
      for (const item of data.value ?? []) items.push(item)
      next = data['@odata.nextLink'] ?? null
    }
    return items
  }

  async _listRecursive(subPath, prefix = '') {
    const url = subPath
      ? `${APPROOT}:/${subPath}:/children`
      : `${APPROOT}/children`
    const value = await this._listAllChildren(url)
    const items = []
    for (const item of value) {
      const name = item.name
      const path = prefix ? `${prefix}/${name}` : name
      if (item.folder) {
        const children = await this._listRecursive(subPath ? `${subPath}/${name}` : name, path)
        items.push({ name, type: 'directory', path, children })
      } else if (name.endsWith('.md')) {
        items.push({ name, type: 'file', path })
      }
    }
    return items
  }

  async _ensureSubfolder(subPath) {
    const parts = subPath.split('/')
    let current = ''
    for (const part of parts) {
      const parentUrl = current
        ? `${APPROOT}:/${current}:/children`
        : `${APPROOT}/children`
      current = current ? `${current}/${part}` : part
      const checkUrl = `${APPROOT}:/${current}`
      const res = await fetch(checkUrl, { headers: this._authHeader() })
      if (res.status === 404) {
        await fetch(parentUrl, {
          method: 'POST',
          headers: { ...this._authHeader(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: part, folder: {}, '@microsoft.graph.conflictBehavior': 'rename' }),
        })
      }
    }
  }

  async _startPKCE() {
    const verifier = _randomBase64(32)
    const challenge = await _sha256Base64url(verifier)
    const state = _randomBase64(16)
    sessionStorage.setItem('onedrive_verifier', verifier)
    sessionStorage.setItem('onedrive_state', state)
    sessionStorage.setItem('onedrive_pending', '1')

    const params = new URLSearchParams({
      client_id: CLIENT_ID,
      response_type: 'code',
      redirect_uri: _redirectUri(),
      scope: SCOPES,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
    window.location.href = `${AUTH_ENDPOINT}?${params}`
  }

  async _exchangeCode(code, state) {
    const storedState = sessionStorage.getItem('onedrive_state')
    const verifier = sessionStorage.getItem('onedrive_verifier')
    if (!verifier || storedState !== state) return false

    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: 'authorization_code',
      code,
      redirect_uri: _redirectUri(),
      code_verifier: verifier,
    })
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    })
    if (!res.ok) return false
    const data = await res.json()
    this._saveTokens(data)
    sessionStorage.removeItem('onedrive_verifier')
    sessionStorage.removeItem('onedrive_state')
    sessionStorage.removeItem('onedrive_pending')
    return true
  }

  async _refreshAccessToken({ signal } = {}) {
    if (!this._refreshToken) return false
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: this._refreshToken,
      scope: SCOPES,
    })
    const res = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal,
    })
    if (!res.ok) { this._clearTokens(); return false }
    this._saveTokens(await res.json())
    return true
  }

  /**
   * True if the provider cannot read/write because tokens are missing or expired
   * and refresh failed. Call `pick()` to re-authenticate.
   */
  needsAuth() {
    return !this._isTokenValid() && !this._refreshToken
  }

  async _ensureToken({ signal } = {}) {
    if (this._isTokenValid()) return
    if (this._refreshToken) {
      const ok = await this._refreshAccessToken({ signal })
      if (ok) return
    }
    // Do NOT redirect automatically here — throw so callers can handle gracefully.
    // The user must explicitly click "Re-connect" (which calls pick()) to re-auth.
    throw new Error('OneDrive authentication required. Please re-connect in Settings.')
  }

  _isTokenValid() {
    return !!(this._token && this._expiresAt && Date.now() < this._expiresAt)
  }

  _authHeader() {
    return { Authorization: `Bearer ${this._token}` }
  }

  _saveTokens(data) {
    this._token = data.access_token
    if (data.refresh_token) this._refreshToken = data.refresh_token
    this._expiresAt = Date.now() + (data.expires_in ?? 3600) * 1000 - 60_000
    localStorage.setItem('od_token', this._token)
    localStorage.setItem('od_refresh', this._refreshToken ?? '')
    localStorage.setItem('od_expires', String(this._expiresAt))
  }

  _loadTokens() {
    this._token = localStorage.getItem('od_token') || null
    this._refreshToken = localStorage.getItem('od_refresh') || null
    const exp = localStorage.getItem('od_expires')
    this._expiresAt = exp ? parseInt(exp, 10) : null
  }

  _clearTokens() {
    this._token = null; this._refreshToken = null; this._expiresAt = null
    localStorage.removeItem('od_token')
    localStorage.removeItem('od_refresh')
    localStorage.removeItem('od_expires')
  }

  /** Remove all persisted credentials so re-adding requires a fresh OAuth flow. */
  async forget() {
    this._clearTokens()
  }
}

function _redirectUri() {
  return `${window.location.origin}${window.location.pathname}`
}

function _randomBase64(bytes) {
  const arr = new Uint8Array(bytes)
  crypto.getRandomValues(arr)
  return btoa(String.fromCharCode(...arr)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}

async function _sha256Base64url(str) {
  const data = new TextEncoder().encode(str)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '')
}
