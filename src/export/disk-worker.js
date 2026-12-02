const FILE = 'lumina-export.mp4';
const META = 'lumina-export-meta.json';

let handle = null;
let chain = Promise.resolve();

function fail(id, error) {
  self.postMessage({
    type: 'error',
    id,
    message: error?.message || '无法把视频写到磁盘'
  });
}

async function directory() {
  if (!navigator.storage?.getDirectory) throw new Error('当前浏览器不能把视频直接写到磁盘');
  return navigator.storage.getDirectory();
}

async function open() {
  await navigator.storage?.persist?.();
  const root = await directory();
  await root.removeEntry(META).catch(() => {});
  const file = await root.getFileHandle(FILE, { create: true });
  handle = await file.createSyncAccessHandle();
  handle.truncate(0);
}

function writeAt(bytes, position) {
  if (!handle) throw new Error('视频文件还没有准备好');
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = handle.write(bytes.subarray(offset), { at: position + offset });
    if (!written) throw new Error('写入视频时被中断');
    offset += written;
  }
  handle.flush();
}

async function finish(filename) {
  if (!handle) throw new Error('视频文件还没有准备好');
  handle.flush();
  const size = handle.getSize();
  handle.close();
  handle = null;
  const root = await directory();
  const metaHandle = await root.getFileHandle(META, { create: true });
  const writable = await metaHandle.createWritable();
  await writable.write(JSON.stringify({
    complete: true,
    filename: filename || 'Lumina.mp4',
    size,
    savedAt: Date.now()
  }));
  await writable.close();
  return size;
}

async function abort() {
  try {
    handle?.close();
  } catch {
    /* already closed */
  }
  handle = null;
  try {
    const root = await directory();
    await root.removeEntry(FILE).catch(() => {});
    await root.removeEntry(META).catch(() => {});
  } catch {
    /* storage is already unavailable */
  }
}

self.onmessage = (event) => {
  const msg = event.data || {};
  chain = chain.then(async () => {
    if (msg.type === 'open') {
      await open();
      self.postMessage({ type: 'opened', id: msg.id });
    } else if (msg.type === 'write') {
      writeAt(msg.bytes, msg.position);
      self.postMessage({ type: 'wrote', id: msg.id });
    } else if (msg.type === 'finish') {
      const size = await finish(msg.filename);
      self.postMessage({ type: 'finished', id: msg.id, size });
    } else if (msg.type === 'abort') {
      await abort();
      self.postMessage({ type: 'aborted', id: msg.id });
    }
  }).catch((error) => fail(msg.id, error));
};
