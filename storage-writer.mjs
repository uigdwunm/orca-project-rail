// One independent queue per storage key. Only the newest pending value is needed.
export function retryDelay(failures) {
  return [1000, 3000, 10000][failures] ?? 30000;
}

export function createStorageWriter(write, message, warn) {
  let failures = 0, disposed = false;
  let pending, firstChange, deadline, timer, writing, warning;

  function save(value) {
    if (disposed) return;
    pending = value;
    if (failures) return;
    const now = Date.now();
    firstChange ??= now;
    deadline = Math.min(now + 300, firstChange + 2000);
    schedule();
  }

  function schedule() {
    if (disposed || writing || !pending) return;
    clearTimeout(timer);
    if (deadline <= Date.now()) flush();
    else timer = setTimeout(flush, deadline - Date.now());
  }

  function flush() {
    const value = structuredClone(pending);
    pending = firstChange = undefined;
    writing = Promise.resolve().then(() => write(value)).then(() => {
      failures = 0;
      warning = undefined;
    }).catch(cause => {
      pending ??= value;
      deadline = Date.now() + retryDelay(failures++);
      if (failures === 2) {
        warning = message;
        warn(warning, new Error(warning, { cause }));
      }
    }).finally(() => {
      writing = undefined;
      schedule();
    });
    return writing;
  }

  async function dispose() {
    if (disposed) return writing;
    disposed = true;
    clearTimeout(timer);
    if (writing) await writing;
    if (pending) await flush();
  }

  return { save, dispose, get warning() { return warning; } };
}
