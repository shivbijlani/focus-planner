// OneDrive provider — Microsoft Graph + PKCE OAuth, AppFolder scope.
//
// Two halves:
//  - `oneDriveProvider({clientId, ...})` is called on the *main thread* to produce
//    a provider config descriptor. The descriptor is serialisable (no closures)
//    so it can be sent to the service worker via postMessage.
//  - HTTP helpers (getRemote/putRemote/listRemote/refresh) are pure functions
//    that work in both main and SW contexts.

import { generateCodeVerifier, generateCodeChallenge, generateState } from '../auth/pkce.js'
import { getTokens, setTokens, clearTokens, isExpired } from '../auth/tokenStore.js'
import { fetchWithTimeout } from '../fetchWithTimeout.js'
import { remoteHashesFrom } from '../contentHash.js'
import { isSyncedPath } from '../reconcile.js'

const PROVIDER_ID = 'onedrive'
const GRAPH_BASE = 'https://graph.microsoft.com/v1.0'
const AUTH_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize'
const TOKEN_ENDPOINT = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
const SCOPES = 'Files.ReadWrite.AppFolder offline_access'
const APPROOT = `${GRAPH_BASE}/me/drive/special/approot`

/** Public factory called by consumers on the main thread. */
export function oneDriveProvider({ clientId }) {
  return {
    id: PROVIDER_ID,
    displayName: 'OneDrive',
    clientId,
    scopes: SCOPES,
    authEndpoint: AUTH_ENDPOINT,
    tokenEndpoint: TOKEN_ENDPOINT,

    // Main-thread OAuth helpers
    startAuth: (redirectUri) => startAuth(clientId, redirectUri),
    completeAuth: (params, redirectUri) => completeAuth(clientId, params, redirectUri),

    // Isomorphic HTTP helpers used by the SW
    listRemote,
    probeChanges,
    readRemote,
    writeRemote,
    deleteRemote,
    refresh: (refreshToken) => refresh(clientId, refreshToken),
  }
}

// ---- OAuth (main thread) ----

async function startAuth(clientId, redirectUri) {
  const codeVerifier = generateCodeVerifier()
  const codeChallenge = await generateCodeChallenge(codeVerifier)
  const state = generateState()
  sessionStorage.setItem(`${PROVIDER_ID}_code_verifier`, codeVerifier)
  sessionStorage.setItem(`${PROVIDER_ID}_state`, state)

  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPES,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  })
  window.location.href = `${AUTH_ENDPOINT}?${params}`
}

async function completeAuth(clientId, params, redirectUri) {
  const code = params.get('code')
  const state = params.get('state')
  if (!code || !state) return false

  const storedState = sessionStorage.getItem(`${PROVIDER_ID}_state`)
  const codeVerifier = sessionStorage.getItem(`${PROVIDER_ID}_code_verifier`)
  if (!storedState || storedState !== state) throw new Error('OneDrive: invalid OAuth state')
  if (!codeVerifier) throw new Error('OneDrive: missing PKCE verifier')

  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'authorization_code',
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  })
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) throw new Error(`OneDrive token exchange failed: ${res.status}`)
  const data = await res.json()
  await setTokens(PROVIDER_ID, {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + data.expires_in * 1000,
  })
  sessionStorage.removeItem(`${PROVIDER_ID}_state`)
  sessionStorage.removeItem(`${PROVIDER_ID}_code_verifier`)
  return true
}

// ---- Token refresh (isomorphic) ----

async function refresh(clientId, refreshToken) {
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: SCOPES,
  })
  const res = await fetch(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })
  if (!res.ok) {
    await clearTokens(PROVIDER_ID)
    throw new Error('reconnect-required')
  }
  const data = await res.json()
  const record = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
  }
  await setTokens(PROVIDER_ID, record)
  return record
}

async function ensureToken(providerConfig) {
  let rec = await getTokens(PROVIDER_ID)
  if (!rec) throw new Error('reconnect-required')
  if (isExpired(rec)) {
    if (!rec.refreshToken) throw new Error('reconnect-required')
    rec = await refresh(providerConfig.clientId, rec.refreshToken)
  }
  return rec.accessToken
}

// ---- HTTP (isomorphic) ----

// Graph throttles with 429 (and sheds load with 503/504) plus Retry-After.
// Short waits are absorbed here; a longer one surfaces as a transient error that
// carries retryAfterMs, so the worker schedules its retry then instead of
// hammering the API or giving up until the next page load (#789).
const MAX_INLINE_RETRY_MS = 10_000
const RETRYABLE = new Set([429, 503, 504])
export function retryAfterMs(res, attempt) {
  const header = res.headers?.get?.('Retry-After')
  const seconds = Number(header)
  if (header && Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = header ? Date.parse(header) : NaN
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return Math.min(1000 * 2 ** attempt, 8000)
}
export async function fetch(input, init, { sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchWithTimeout(input, init)
    if (!RETRYABLE.has(res.status)) return res
    const wait = retryAfterMs(res, attempt)
    if (attempt >= 2 || wait > MAX_INLINE_RETRY_MS) {
      const error = new Error(`OneDrive is busy (${res.status}); retrying in ${Math.ceil(wait / 1000)}s`)
      error.transient = true
      error.retryAfterMs = wait
      throw error
    }
    await sleep(wait)
  }
}

async function listRemote(providerConfig) {
  const token = await ensureToken(providerConfig)
  return listFolderRecursive(token, '')
}

// Recursively enumerate every file under the app folder, returning paths
// relative to approot (e.g. `journal/task-1.md`). The previous implementation
// only listed the app-folder root, so files in subfolders (journals) were
// invisible to sync — they were never pulled and their remote deletions were
// never reconciled, which let stale local copies resurrect like ghosts.
//
// Microsoft Graph paginates `/children`: it returns at most ~200 items per
// response and hands back an `@odata.nextLink` URL for the next page. The
// earlier version read only the FIRST page, so once a folder (e.g. `journal/`)
// grew past ~200 files, the overflow was silently dropped — those journals were
// never pulled into the local mirror and never appeared in the sidebar. We now
// follow `@odata.nextLink` until every page is consumed.
// Folders are listed with bounded parallelism: a sequential walk paid one
// round trip per folder per cycle, which dominated an idle sync (#789).
const LIST_CONCURRENCY = 6
export async function listFolderRecursive(token, prefix) {
  const out = []
  const folders = [prefix]
  let active = 0
  let failure = null
  await new Promise((resolve) => {
    const pump = () => {
      if (failure || (!folders.length && !active)) return resolve()
      while (!failure && folders.length && active < LIST_CONCURRENCY) {
        const folder = folders.shift()
        active++
        listOneFolder(token, folder, out, folders)
          .catch(error => { failure = failure || error })
          .finally(() => { active--; pump() })
      }
    }
    pump()
  })
  if (failure) throw failure
  return out
}

async function listOneFolder(token, prefix, out, folders) {
  const firstUrl = prefix
    ? `${APPROOT}:/${encodePath(prefix)}:/children?$select=name,lastModifiedDateTime,file,folder`
    : `${APPROOT}/children?$select=name,lastModifiedDateTime,file,folder`
  let nextUrl = firstUrl
  while (nextUrl) {
    const res = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${token}` },
    })
    // A 404 on the very first request means the folder doesn't exist yet.
    // A folder removed between listings is simply empty.
    if (res.status === 404 && nextUrl === firstUrl) return
    if (!res.ok) throw new Error(`OneDrive list failed: ${res.status}`)
    const data = await res.json()
    for (const item of data.value || []) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.name.startsWith('.') || !isSyncedPath(rel)) continue
      if (item.folder) {
        folders.push(rel)
      } else if (item.file) {
        out.push({
          name: rel,
          mtime: new Date(item.lastModifiedDateTime).getTime(),
          hashes: remoteHashesFrom(item.file.hashes),
        })
      }
    }
    nextUrl = data['@odata.nextLink'] || null
  }
}

// Remote change feed (#789). Graph's delta API reports what changed in the app
// folder since a saved link. Sync uses it only as a cheap "did anything change?"
// probe: no change means the last full listing is still accurate, so an idle,
// reload or open cycle costs one request instead of a recursive listing. Any
// change, an expired link (410) or an unsupported request falls back to a full
// listing, so correctness never depends on interpreting delta items.
const MAX_DELTA_PAGES = 50
async function probeChanges(providerConfig, { deltaLink, ignore = [] } = {}) {
  const token = await ensureToken(providerConfig)
  const skip = new Set(ignore)
  let url = deltaLink || `${APPROOT}/delta?token=latest`
  let changed = !deltaLink
  const info = { status: 0, pages: 0, items: 0, changes: [] }
  for (; url && info.pages < MAX_DELTA_PAGES; info.pages++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
    info.status = res.status
    if (!res.ok) {
      if (res.status === 401 || res.status >= 500) throw new Error(`OneDrive delta failed: ${res.status}`)
      let code = ''
      try { code = (await res.json())?.error?.code || '' } catch { /* body is optional */ }
      return { deltaLink: null, changed: true, info: { ...info, error: code || `HTTP ${res.status}` } }
    }
    const data = await res.json()
    const value = data.value || []
    info.items += value.length
    if (deltaLink) {
      for (const item of value) {
        if (isRemoteChange(item, skip) && info.changes.length < 5) info.changes.push(item.name || '(unnamed)')
      }
      if (info.changes.length) changed = true
    }
    if (data['@odata.deltaLink']) return { deltaLink: data['@odata.deltaLink'], changed, info }
    url = data['@odata.nextLink'] || null
  }
  return { deltaLink: null, changed: true, info: { ...info, error: 'too many pages' } }
}

// A delta entry counts as a change unless it is folder bookkeeping, tool output
// outside sync, or this device's own write/delete from its previous cycle
// (matched by name and exact modified time, or name for deletions).
export function isRemoteChange(item, skip = new Set()) {
  if (item.root) return false
  if (item.folder && !item.deleted) return false
  const name = item.name || ''
  if (name.startsWith('.') || /\/\./.test(item.parentReference?.path || '')) return false
  if (item.deleted) return !(name && skip.has(`${name}|deleted`))
  return !skip.has(`${name}|${Date.parse(item.lastModifiedDateTime)}`)
}

async function readRemote(providerConfig, filename) {
  const token = await ensureToken(providerConfig)
  const res = await fetch(`${APPROOT}:/${encodePath(filename)}:/content`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`OneDrive read failed: ${res.status}`)
  return await res.text()
}

async function writeRemote(providerConfig, filename, contents) {
  const token = await ensureToken(providerConfig)
  const res = await fetch(`${APPROOT}:/${encodePath(filename)}:/content`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: contents,
  })
  if (!res.ok) throw new Error(`OneDrive write failed: ${res.status}`)
  const data = await res.json()
  return { mtime: new Date(data.lastModifiedDateTime).getTime(), hashes: remoteHashesFrom(data.file?.hashes) }
}

async function deleteRemote(providerConfig, filename) {
  const token = await ensureToken(providerConfig)
  const res = await fetch(`${APPROOT}:/${encodePath(filename)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (res.status !== 204 && res.status !== 404) {
    throw new Error(`OneDrive delete failed: ${res.status}`)
  }
}

// Encode each path segment for use in a Graph drive-item path while preserving
// the `/` separators (encodeURIComponent would turn them into %2F and break
// subfolder addressing).
function encodePath(path) {
  return String(path).split('/').map(encodeURIComponent).join('/')
}
