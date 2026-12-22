// Content hashes that cloud listings already return, so sync can tell whether a
// file actually differs without downloading or re-uploading it (#789).
//
// OneDrive's `file.hashes` carries quickXorHash on every account type, and
// sha1Hash/sha256Hash on some. Google Drive returns md5Checksum, which Web
// Crypto cannot compute, so Drive files fall back to mtime-only decisions.

const WIDTH = 160
const SHIFT = 11

// Microsoft's QuickXorHash: each byte is XORed into a 160-bit circular vector at
// bit offset (index * 11) mod 160, then the 64-bit little-endian length is
// XORed into the last 8 bytes. Returned as base64, matching Graph.
export function quickXorHash(bytes) {
  const out = new Uint8Array(WIDTH / 8)
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]
    if (!b) continue
    const pos = (i * SHIFT) % WIDTH
    for (let bit = 0; bit < 8; bit++) {
      if ((b >> bit) & 1) {
        const p = (pos + bit) % WIDTH
        out[p >> 3] ^= 1 << (p & 7)
      }
    }
  }
  let len = BigInt(bytes.length)
  for (let i = 0; i < 8; i++) {
    out[WIDTH / 8 - 8 + i] ^= Number(len & 0xffn)
    len >>= 8n
  }
  let binary = ''
  for (const b of out) binary += String.fromCharCode(b)
  return btoa(binary)
}

async function digestHex(algorithm, bytes) {
  const digest = await crypto.subtle.digest(algorithm, bytes)
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
}

// Normalise a provider's hash facet into the shape sync compares against.
export function remoteHashesFrom(hashes) {
  if (!hashes) return null
  const out = {}
  if (hashes.quickXorHash) out.quickXor = hashes.quickXorHash
  if (hashes.sha256Hash) out.sha256 = String(hashes.sha256Hash).toLowerCase()
  if (hashes.sha1Hash) out.sha1 = String(hashes.sha1Hash).toLowerCase()
  return Object.keys(out).length ? out : null
}

// True only when a hash the provider reported positively matches the content
// as it would be uploaded (UTF-8). Unknown or absent hashes are never a match.
export async function matchesRemoteHash(content, hashes) {
  if (content == null || !hashes) return false
  const bytes = new TextEncoder().encode(content)
  if (hashes.sha256) return hashes.sha256 === await digestHex('SHA-256', bytes)
  if (hashes.sha1) return hashes.sha1 === await digestHex('SHA-1', bytes)
  if (hashes.quickXor) return hashes.quickXor === quickXorHash(bytes)
  return false
}
