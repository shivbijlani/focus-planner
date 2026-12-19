// @vitest-environment jsdom
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'

const mocks = vi.hoisted(() => ({ syncDocs: vi.fn(), loadIndex: vi.fn(), host: {} }))
vi.mock('../storage/storage.js', () => ({ syncDocs: mocks.syncDocs, onLocalChange: () => () => {} }))
vi.mock('./docsStore.js', () => ({
  loadIndex: mocks.loadIndex,
  draftScopeKey: scope => JSON.stringify(scope),
}))
vi.mock('#planner/host-provider', () => ({ useHost: () => mocks.host }))
vi.mock('./Library.jsx', () => ({ default: ({ index }) => <div>Cached library: {index.docs['d-aaaaaa'].title}</div> }))
vi.mock('./DocView.jsx', () => ({ default: ({ docId }) => <div>Cached document: {docId}</div> }))
import DocsApp from './DocsApp.jsx'

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

describe('Docs cache-first sync', () => {
  it('waits for the first online snapshot before rendering an uncached direct link', async () => {
    let finish
    mocks.syncDocs.mockReturnValue(new Promise(resolve => { finish = resolve }))
    mocks.loadIndex.mockResolvedValueOnce(null).mockResolvedValue({ docs: { 'd-aaaaaa': { title: 'Fresh' } } })
    window.history.replaceState({}, '', '#/d/d-aaaaaa')
    const bootStorage = async () => ({
      hasSources: true, syncEligible: true, draftScope: { accountId: 'account', sourceId: 'source' },
    })
    render(<DocsApp bootStorage={bootStorage} />)
    expect(await screen.findByText('Syncing latest...')).toBeTruthy()
    expect(screen.queryByText(/Cached document/)).toBeNull()
    finish({ accountKey: 'account-a' })
    expect(await screen.findByText('Cached document: d-aaaaaa')).toBeTruthy()
  })

  it('renders the cached document while an acknowledged pull is pending, then refreshes', async () => {
    let finish
    const pull = new Promise(resolve => { finish = resolve })
    mocks.syncDocs.mockReturnValue(pull)
    mocks.loadIndex.mockResolvedValue({ docs: { 'd-aaaaaa': { title: 'Cached' } } })
    window.history.replaceState({}, '', '#/d/d-aaaaaa')
    const bootStorage = async () => ({
      hasSources: true, syncEligible: true, syncReady: Promise.resolve(), warnings: [],
      draftScope: { accountId: 'account', sourceId: 'source' },
    })
    render(<DocsApp bootStorage={bootStorage} />)
    expect(await screen.findByText('Cached document: d-aaaaaa')).toBeTruthy()
    expect(screen.getByText('Syncing latest...')).toBeTruthy()
    expect(mocks.syncDocs).toHaveBeenCalledWith('pull')
    finish({ conflicts: [], accountKey: 'account-a' })
    await waitFor(() => expect(screen.queryByText('Syncing latest...')).toBeNull())
    expect(mocks.loadIndex.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})
