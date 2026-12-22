import { describe, expect, it } from 'vitest'
import { matchesRemoteHash, quickXorHash, remoteHashesFrom } from './contentHash.js'

const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0))

// Vectors from rclone's quickxorhash tests, which are checked against OneDrive.
const VECTORS = [
  ['', 'AAAAAAAAAAAAAAAAAAAAAAAAAAA='],
  ['Sg==', 'SgAAAAAAAAAAAAAAAQAAAAAAAAA='],
  ['tbQ=', 'taAFAAAAAAAAAAAAAgAAAAAAAAA='],
  ['2fuxhBJXtpWFe8dOfdGeHw==', 'O9tHLAghgSvYohKFyMMxnNCHaHg='],
  ['XJZSOiNO2bmfKnTKD7fztcQX', '/6ZArHQwAidkIxefQgEdlPGAW8w='],
  ['YnF4smoy9hox2jBlJ3VUa4qyCRhOZbWcmFGIiszTT4zAdYHsqJazyg==', 'arkIn+ELddmE8N34J9ydyFKW+9w='],
]

describe('contentHash', () => {
  it.each(VECTORS)('quickXorHash(%s) matches OneDrive', (input, expected) => {
    expect(quickXorHash(b64(input))).toBe(expected)
  })

  it('wraps past 160 bits for content longer than 20 bytes', () => {
    const long = new TextEncoder().encode('# Journal\n'.repeat(200))
    const value = quickXorHash(long)
    expect(value).toHaveLength(28)
    expect(value).not.toBe(quickXorHash(new TextEncoder().encode('# Journal\n'.repeat(201))))
  })

  it('matches only on a positive hash comparison of the UTF-8 content', async () => {
    const content = '# Café ✓\n'
    const quickXor = quickXorHash(new TextEncoder().encode(content))
    expect(await matchesRemoteHash(content, remoteHashesFrom({ quickXorHash: quickXor }))).toBe(true)
    expect(await matchesRemoteHash(content + ' ', remoteHashesFrom({ quickXorHash: quickXor }))).toBe(false)
    expect(await matchesRemoteHash(content, null)).toBe(false)
    expect(await matchesRemoteHash(null, { quickXor })).toBe(false)
    expect(remoteHashesFrom({ crc32Hash: 'x' })).toBeNull()
  })

  it('prefers SHA-256 when the provider reports it', async () => {
    const sha256Hash = '9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B2B0B822CD15D6C15B0F00A08'
    expect(await matchesRemoteHash('test', remoteHashesFrom({ sha256Hash, quickXorHash: 'wrong' }))).toBe(true)
  })
})
