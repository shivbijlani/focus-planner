import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTokens, getTokens, setTokens } from '../auth/tokenStore.js'
import { oneDriveProvider } from './oneDrive.js'

describe('OneDrive Docs session ownership', () => {
  const provider = oneDriveProvider({ clientId: 'test-client' })
  const tokens = (name) => ({ accessToken: `access-${name}`, refreshToken: `refresh-${name}`, expiresAt: Date.now() + 3600000 })

  beforeEach(async () => { await clearTokens('onedrive') })
  afterEach(async () => { vi.unstubAllGlobals(); await clearTokens('onedrive') })

  it('pins remote reads to the captured app-folder identity after a reconnect', async () => {
    await setTokens('onedrive', tokens('a'))
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'folder-a', parentReference: { driveId: 'drive-a' } })))
      .mockResolvedValueOnce(new Response('account A content'))
    vi.stubGlobal('fetch', fetch)
    const session = await provider.captureDocsSession(provider)
    await setTokens('onedrive', tokens('b'))
    expect(session.identity).toBe(JSON.stringify(['drive-a', 'folder-a']))
    expect(await provider.readRemote(session.provider, 'docs/index.json')).toBe('account A content')
    expect(fetch.mock.calls[1][1].headers.Authorization).toBe('Bearer access-a')
  })

  it('fails closed when Graph omits stable app-folder identity', async () => {
    await setTokens('onedrive', tokens('a'))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 'folder-a' }))))
    await expect(provider.captureDocsSession(provider)).rejects.toThrow('did not identify')
  })

  it('uses a create-only Graph session and sends UTF-8 bytes to its upload URL without authorization', async () => {
    await setTokens('onedrive', tokens('a'))
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ uploadUrl: 'https://upload.example/record' }))
      .mockResolvedValueOnce(Response.json({ lastModifiedDateTime: '2026-12-19T00:00:00Z' }, { status: 201 }))
    vi.stubGlobal('fetch', fetch)
    const content = JSON.stringify({ body: 'caf\u00e9' })
    const bytes = new TextEncoder().encode(content)
    await provider.createOnly(provider, 'docs/d-abcdef/record.json', content)
    const [[url, session], [uploadUrl, upload]] = fetch.mock.calls
    expect(url).toMatch(/docs\/d-abcdef\/record\.json:\/createUploadSession$/)
    expect(session.method).toBe('POST')
    expect(JSON.parse(session.body).item['@microsoft.graph.conflictBehavior']).toBe('fail')
    expect(uploadUrl).toBe('https://upload.example/record')
    expect(upload.method).toBe('PUT')
    expect(upload.headers).toEqual({ 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}` })
    expect(upload.body).toEqual(bytes)
  })

  it('does not replace a newly connected account with an in-flight old refresh', async () => {
    await setTokens('onedrive', tokens('a'))
    vi.stubGlobal('fetch', vi.fn(async () => {
      await setTokens('onedrive', tokens('b'))
      return new Response(JSON.stringify({ access_token: 'refreshed-a', refresh_token: 'refreshed-refresh-a', expires_in: 3600 }))
    }))
    await expect(provider.refresh('refresh-a')).rejects.toThrow('account changed')
    expect((await getTokens('onedrive')).accessToken).toBe('access-b')
  })
})
