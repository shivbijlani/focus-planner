/* Generated from scripts/docs-recovery-export.js; do not edit by hand. */
(() => {
  // src/docs-app/recoveryExport.js
  var sensitivePath = (path) => typeof path === "string" && (path.startsWith("docs/") || path.startsWith("sync-conflicts/docs/"));
  function localKey(key) {
    if (key === "fp-active-source") return true;
    if (key.startsWith("fp-docs-drafts:") || key.startsWith("fp-docs-pending-send:")) return true;
    for (const prefix of ["fp-file:", "folder-sync:"]) {
      if (key.startsWith(prefix) && sensitivePath(key.slice(prefix.length))) return true;
    }
    return false;
  }
  function metaValue(key, value) {
    if (typeof key !== "string") return void 0;
    for (const prefix of ["local:", "applied:", "docs-owner:"]) {
      if (key.startsWith(prefix) && sensitivePath(key.slice(prefix.length))) return value;
    }
    if (key.startsWith("docs-binding:")) return value;
    const mtime = /^mtime:[^:]+:(.*)$/.exec(key);
    if (mtime && sensitivePath(mtime[1])) return value;
    if (key.startsWith("pending:")) {
      if (!Array.isArray(value)) throw new Error(`Invalid pending sync metadata: ${key}`);
      return value.filter(sensitivePath);
    }
    return void 0;
  }
  function jsonSafe(value) {
    if (value === null || typeof value === "string" || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(jsonSafe);
    if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
    return Object.values(value).every(jsonSafe);
  }
  function openExisting(name, indexedDb) {
    return new Promise((resolve, reject) => {
      const request = indexedDb.open(name);
      let missing = false;
      request.onupgradeneeded = () => {
        missing = true;
        request.transaction.abort();
      };
      request.onerror = () => missing ? resolve(null) : reject(request.error);
      request.onsuccess = () => resolve(request.result);
      request.onblocked = () => reject(new Error(`Cannot open ${name}; close other Planner windows and retry`));
    });
  }
  async function readStores(name, wanted, indexedDb) {
    const db = await openExisting(name, indexedDb);
    if (!db) return null;
    try {
      for (const store of wanted) {
        if (!db.objectStoreNames.contains(store)) throw new Error(`${name} is missing the ${store} store`);
      }
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(wanted, "readonly");
        const result = Object.fromEntries(wanted.map((store) => [store, []]));
        for (const name2 of wanted) {
          const request = tx.objectStore(name2).openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            result[name2].push([cursor.key, cursor.value]);
            cursor.continue();
          };
        }
        tx.oncomplete = () => resolve(result);
        tx.onabort = tx.onerror = () => reject(tx.error || new Error(`Could not read ${name}`));
      });
    } finally {
      db.close();
    }
  }
  async function snapshot(indexedDb, local) {
    const localEntries = [];
    for (let i = 0; i < local.length; i++) {
      const key = local.key(i);
      if (key && localKey(key)) localEntries.push([key, local.getItem(key)]);
    }
    localEntries.sort(([a], [b]) => a.localeCompare(b));
    const files = await readStores("focus-planner", ["files"], indexedDb);
    const sync = await readStores("folder-sync", ["meta", "queue"], indexedDb);
    const result = {
      localStorage: localEntries,
      files: files?.files.filter(([key]) => sensitivePath(key)) ?? null,
      mirror: sync ? sync.meta.flatMap(([key, value]) => {
        const selected = metaValue(key, value);
        return selected === void 0 ? [] : [[key, selected]];
      }) : null,
      queue: sync?.queue.filter(([key]) => sensitivePath(key)) ?? null
    };
    if (!jsonSafe(result)) throw new Error("Docs recovery data contains an unsupported value; no export was created");
    return result;
  }
  async function collectDocsRecoveryExport({
    indexedDb = indexedDB,
    local = localStorage,
    origin = location.origin,
    now = () => /* @__PURE__ */ new Date()
  } = {}) {
    const first = await snapshot(indexedDb, local);
    const second = await snapshot(indexedDb, local);
    if (JSON.stringify(first) !== JSON.stringify(second)) {
      throw new Error("Docs data changed during export; close other Planner windows and retry");
    }
    return { format: "planner-docs-recovery-export", version: 1, origin, capturedAt: now().toISOString(), data: second };
  }
  function downloadDocsRecoveryExport(archive) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(archive, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `planner-docs-recovery-${archive.capturedAt.replace(/[:.]/g, "-")}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 6e4);
  }

  // scripts/docs-recovery-export.js
  collectDocsRecoveryExport().then((archive) => {
    downloadDocsRecoveryExport(archive);
    console.info("Docs recovery export requested. Verify the downloaded file before continuing. No browser data was changed.");
  }).catch((error) => {
    console.error("Docs recovery export failed; no browser data was changed:", error);
  });
})();
