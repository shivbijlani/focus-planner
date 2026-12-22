import { describe, expect, it } from 'vitest'
import { cleanupCategory, makeFileArchive } from './fileCleanup.js'

describe('technical clutter and cleanup', () => {
  it('offers only recognized tool outputs and old backup copies, never recovery or live files', () => {
    expect(cleanupCategory('.playwright-mcp/console.log')).toBe('Tooling leftovers')
    expect(cleanupCategory('ig-home.md')).toBe('Tooling leftovers')
    expect(cleanupCategory('user-settings.md.bak-20260907')).toBe('Old backup copies')
    for (const path of ['planner.md', 'journal/task-1.md', 'journal/task-1-briefing.md', 'docs/report.bak', 'sync-conflicts/planner.md.bak-123', 'agent-lore.md', 'planner-rave.md']) {
      expect(cleanupCategory(path)).toBeNull()
    }
  })
  it('archives every selected path with its exact content', async () => {
    const result = JSON.parse(await makeFileArchive(['a.bak', 'b.bak'], async path => `body:${path}`))
    expect(result.files).toEqual({ 'a.bak': 'body:a.bak', 'b.bak': 'body:b.bak' })
    await expect(makeFileArchive(['a.bak'], async () => { throw new Error('read failed') })).rejects.toThrow('read failed')
  })
})
