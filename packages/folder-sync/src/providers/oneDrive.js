// OneDrive provider — Microsoft Graph + PKCE OAuth, AppFolder scope.
//
// Two halves:
//  - `oneDriveProvider({clientId, ...})` is called on the *main thread* to produce
//    a provider config descriptor. The descriptor is serialisable (no closures)
//    so it can be sent to the service worker via postMessage.
//  - HTTP helpers (getRemote/putRemote/listRemote/refresh) are pure functions
//    that work in both main and SW contexts.

import { generateCodeVerifier, generateCodeChallenge, generateState } from '../auth/pkce.js'
import { getTokens, setTokens, replaceTokensIfUnchanged, isExpired } from '../auth/tokenStore.js'
import { fetchWithTimeout as fetch } from '../fetchWithTimeout.js'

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
    readRemote,
    writeRemote,
    createOnly,
    captureDocsSession,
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
  const expected = await getTokens(PROVIDER_ID)
  if (!expected || expected.refreshToken !== refreshToken) throw new Error('OneDrive account changed while refreshing')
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
  if (!res.ok) throw new Error('reconnect-required')
  const data = await res.json()
  const record = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || refreshToken,
    expiresAt: Date.now() + data.expires_in * 1000,
  }
  if (!await replaceTokensIfUnchanged(PROVIDER_ID, expected, record)) {
    throw new Error('OneDrive account changed while refreshing')
  }
  return record
}

async function ensureToken(providerConfig) {
  if (providerConfig.docsAccessToken) return providerConfig.docsAccessToken
  let rec = await getTokens(PROVIDER_ID)
  if (!rec) throw new Error('reconnect-required')
  if (isExpired(rec)) {
    if (!rec.refreshToken) throw new Error('reconnect-required')
    rec = await refresh(providerConfig.clientId, rec.refreshToken)
  }
  return rec.accessToken
}

async function captureDocsSession(providerConfig) {
  const token = await ensureToken(providerConfig)
  const res = await fetch(`${APPROOT}?$select=id,parentReference`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`OneDrive account identity failed: ${res.status}`)
  const item = await res.json()
  const driveId = item.parentReference?.driveId
  if (typeof item.id !== 'string' || !item.id || typeof driveId !== 'string' || !driveId) {
    throw new Error('OneDrive did not identify its drive and app folder')
  }
  return { identity: JSON.stringify([driveId, item.id]), provider: { ...providerConfig, docsAccessToken: token } }
}

// ---- HTTP (isomorphic) ----

async function listRemote(providerConfig, prefix = '') {
  const token = await ensureToken(providerConfig)
  return listFolderRecursive(token, prefix)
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
export async function listFolderRecursive(token, prefix) {
  const firstUrl = prefix
    ? `${APPROOT}:/${encodePath(prefix)}:/children?$select=name,lastModifiedDateTime,file,folder`
    : `${APPROOT}/children?$select=name,lastModifiedDateTime,file,folder`
  const out = []
  let nextUrl = firstUrl
  while (nextUrl) {
    const res = await fetch(nextUrl, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    })
    // A 404 on the very first request means the folder doesn't exist yet.
    if (res.status === 404 && nextUrl === firstUrl) return []
    if (!res.ok) throw new Error(`OneDrive list failed: ${res.status}`)
    const data = await res.json()
    for (const item of data.value || []) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name
      if (item.folder) {
        const children = await listFolderRecursive(token, rel)
        for (const c of children) out.push(c)
      } else if (item.file) {
        out.push({ name: rel, mtime: new Date(item.lastModifiedDateTime).getTime() })
      }
    }
    nextUrl = data['@odata.nextLink'] || null
  }
  return out
}

async function readRemote(providerConfig, filename) {
  const token = await ensureToken(providerConfig)
  const res = await fetch(`${APPROOT}:/${encodePath(filename)}:/content`, {
    headers: { Authorization: `Bearer ${token}` },
    cache: 'no-store',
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
  return { mtime: new Date(data.lastModifiedDateTime).getTime() }
}

// Unlike the small-file PUT endpoint, an upload session documents conflict
// detection when another item with the same name is created during the upload.
async function createOnly(providerConfig, filename, contents) {
  const token = await ensureToken(providerConfig)
  return uploadCreateOnly(token, filename, contents)
}

export async function uploadCreateOnly(token, filename, contents) {
  const url = `${APPROOT}:/${encodePath(filename)}:/createUploadSession`
  const session = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': 'fail' } }),
  })
  if (session.status === 409 || session.status === 412) return { conflict: true }
  if (!session.ok) throw new Error(`OneDrive create session failed: ${session.status}`)
  const { uploadUrl } = await session.json()
  if (typeof uploadUrl !== 'string' || !uploadUrl.startsWith('https://')) {
    throw new Error('OneDrive returned an invalid upload session URL')
  }
  const bytes = new TextEncoder().encode(contents)
  if (!bytes.length) throw new Error('Cannot create an empty Docs record')
  const upload = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` },
    body: bytes,
  })
  if (upload.status === 409 || upload.status === 412) return { conflict: true }
  if (upload.status !== 200 && upload.status !== 201) throw new Error(`OneDrive record upload failed: ${upload.status}`)
  const item = await upload.json()
  return { mtime: new Date(item.lastModifiedDateTime).getTime() }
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
