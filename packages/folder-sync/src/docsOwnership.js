export function isDocsSensitivePath(name) {
  return typeof name === 'string' && (name.startsWith('docs/') || name.startsWith('sync-conflicts/docs/'))
}

export function docsBindingKey(sourceKey) {
  if (typeof sourceKey !== 'string' || !sourceKey) throw new Error('Docs storage source identity is unavailable')
  return `docs-binding:${sourceKey}`
}

export function docsOwnerKey(name) {
  return `docs-owner:${name}`
}
