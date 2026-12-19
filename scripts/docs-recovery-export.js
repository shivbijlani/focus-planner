import { collectDocsRecoveryExport, downloadDocsRecoveryExport } from '../src/docs-app/recoveryExport.js'

collectDocsRecoveryExport().then(archive => {
  downloadDocsRecoveryExport(archive)
  console.info('Docs recovery export requested. Verify the downloaded file before continuing. No browser data was changed.')
}).catch(error => {
  console.error('Docs recovery export failed; no browser data was changed:', error)
})
