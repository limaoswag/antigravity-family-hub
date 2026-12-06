/**
 * @fileoverview Owned cleanup callbacks with ordered, idempotent disposal.
 */

export function createDisposableScope(label) {
  const cleanups = [];
  let disposed = false;
  function run(cleanup) {
    try {
      cleanup();
    } catch (error) {
      console.error(`[${label}] cleanup error:`, error);
    }
  }
  function add(cleanup) {
    if (disposed) run(cleanup);
    else cleanups.push(cleanup);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const cleanup of cleanups.splice(0)) run(cleanup);
  }
  return { add, dispose };
}
