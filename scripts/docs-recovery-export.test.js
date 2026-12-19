import { readFileSync } from 'node:fs'
import { IDBFactory } from 'fake-indexeddb'
import { JSDOM } from 'jsdom'
import { describe, expect, it, vi } from 'vitest'

describe('standalone Docs export snippet', () => {
  it('downloads an archive on the current origin without fetching or writing storage', async () => {
    const dom = new JSDOM('', { url: 'https://plannermd.com/docs.html', runScripts: 'outside-only' })
    const { window } = dom
    window.indexedDB = new IDBFactory()
    window.localStorage.setItem('fp-docs-drafts:d-example', '[{"body":"unsent"}]')
    let blob
    let link
    window.Blob = class {
      constructor(parts) { blob = parts.join('') }
    }
    window.URL.createObjectURL = () => 'blob:test'
    window.URL.revokeObjectURL = () => {}
    window.setTimeout = () => 1
    window.fetch = () => { throw new Error('unexpected network request') }
    window.console.info = vi.fn()
    window.console.error = vi.fn()
    const createElement = window.document.createElement.bind(window.document)
    window.document.createElement = name => {
      link = createElement(name)
      link.click = vi.fn()
      return link
    }
    try {
      window.eval(readFileSync(new URL('./docs-recovery-export.snippet.js', import.meta.url), 'utf8'))
      await vi.waitFor(() => expect(window.console.info).toHaveBeenCalled())
      const archive = JSON.parse(blob)
      expect(archive.origin).toBe('https://plannermd.com')
      expect(archive.data.localStorage).toContainEqual(['fp-docs-drafts:d-example', '[{"body":"unsent"}]'])
      expect(window.localStorage.getItem('fp-docs-drafts:d-example')).toBe('[{"body":"unsent"}]')
      expect(link.download).toMatch(/^planner-docs-recovery-.*\.json$/)
      expect(link.click).toHaveBeenCalled()
      expect(window.console.error).not.toHaveBeenCalled()
    } finally { window.close() }
  })
})
