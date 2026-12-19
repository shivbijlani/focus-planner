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
