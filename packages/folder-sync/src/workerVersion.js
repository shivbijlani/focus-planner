// The sync worker's protocol/behaviour version. The worker stamps it on every
// status broadcast; the page compares it with the version it was built with and
// forces a service-worker update when they differ, so a deploy can never leave
// an older worker running behind a newer UI (#789).
export const WORKER_VERSION = 'sync-4'
