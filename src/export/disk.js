const FILE = 'lumina-export.mp4';
const META = 'lumina-export-meta.json';

async function directory() {
  if (!navigator.storage?.getDirectory) return null;
  return navigator.storage.getDirectory();
}

export function createExportDisk() {
  const worker = new Worker(new URL('./disk-worker.js', import.meta.url), { type: 'module' });
  let seq = 0;
  let failed = null;
  let closed = false;
  const waiters = new Map();
  const rejectAll = (error) => {
    if (!failed) failed = error;
    for (const waiter of waiters.values()) waiter.reject(error);
    waiters.clear();
  };
  worker.onmessage = (event) => {
    const msg = event.data || {};
    const waiter = waiters.get(msg.id);
    if (!waiter) return;
    waiters.delete(msg.id);
    if (msg.type === 'error') waiter.reject(new Error(msg.message || '无法把视频写到磁盘'));
    else waiter.resolve(msg);
  };
  worker.onerror = (event) => {
    rejectAll(new Error(event.message || '无法把视频写到磁盘'));
  };
  const call = (type, extra = {}, transfer = []) => {
    if (failed && type !== 'abort') return Promise.reject(failed);
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiters.set(id, { resolve, reject });
      worker.postMessage({ type, id, ...extra }, transfer);
    });
  };
  let chain = Promise.resolve();
  const track = (promise) => {
    const guarded = promise.catch((error) => {
      failed = failed || error;
      throw error;
    });
    chain = chain.then(() => guarded, () => guarded);
    return guarded;
  };
  const shutdown = () => {
    if (closed) return;
    closed = true;
    worker.terminate();
  };
  return {
    open() {
      return track(call('open'));
    },
    write(data, position) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      return track(call('write', { position, bytes: copy }, [copy.buffer]));
    },
    async drain() {
      try {
        await chain;
      } catch (error) {
        failed = failed || error;
      }
      if (failed) throw failed;
    },
    async finish(filename) {
      await this.drain();
      await call('finish', { filename });
      shutdown();
      const root = await directory();
      const file = await (await root.getFileHandle(FILE)).getFile();
      if (!file.size) throw new Error('没有生成视频');
      return { file, filename, size: file.size };
    },
    async abort() {
      if (closed) return;
      try {
        await call('abort');
      } catch {
        /* the worker may already have failed */
      }
      shutdown();
    }
  };
}

export async function readFinishedExport() {
  try {
    const root = await directory();
    if (!root) return null;
    const metaFile = await (await root.getFileHandle(META)).getFile();
    const meta = JSON.parse(await metaFile.text());
    if (!meta?.complete || !meta.filename) return null;
    const file = await (await root.getFileHandle(FILE)).getFile();
    if (!file.size) return null;
    return { file, filename: meta.filename, size: file.size };
  } catch {
    return null;
  }
}

export async function deleteExportFile() {
  try {
    const root = await directory();
    if (!root) return;
    await root.removeEntry(FILE).catch(() => {});
    await root.removeEntry(META).catch(() => {});
  } catch {
    /* already gone */
  }
}
