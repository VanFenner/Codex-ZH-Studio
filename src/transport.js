// Executed only in the named isolated world. The renderer never learns an
// absolute path, an API capability or a debugging endpoint.
function createStudioTransport(invoke) {
  const own = Object.create(null);
  let serial = 0, closed = false;
  function request(action, payload = {}, timeout = 10000) {
    if (closed) return Promise.reject(Error('stopped'));
    const id = ++serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => receive(id, false), timeout);
      own[id] = { resolve, reject, timer };
      try { invoke(JSON.stringify({ id, action, payload })); }
      catch { receive(id, false); }
    });
  }
  function receive(id, ok, data) {
    const task = own[id];
    if (!task) return;
    delete own[id];
    clearTimeout(task.timer);
    if (ok) task.resolve(data);
    else task.reject(Error('request failed'));
  }

  // Only a detached input owned by this world can receive the approved file.
  // Using a File-backed blob allows native random access without buffering a
  // multi-gigabyte MP4 in Node, base64, or an in-memory Blob.
  const inputs = new Map();
  async function nativeFile(info, signal) {
    const input = document.createElement('input');
    input.type = 'file';
    inputs.set(info.id, input);
    try {
      await request('open', { mediaId: info.id });
      signal.throwIfAborted();
      const file = input.files?.[0];
      if (!file || file.size !== info.size || file.name.normalize() !== info.name.normalize()) {
        throw Error('invalid file');
      }
      return file;
    } finally {
      if (inputs.get(info.id) === input) inputs.delete(info.id);
      input.value = '';
    }
  }

  async function chunk(info, offset, signal) {
    signal.throwIfAborted();
    const base64 = await request('slice', { mediaId: info.id, offset });
    signal.throwIfAborted();
    const raw = atob(base64);
    if (!raw.length || offset + raw.length > info.size) throw Error('incomplete media');
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
    return bytes;
  }
  async function image(info, signal) {
    if (info.size > 4 * 1024 * 1024) return nativeFile(info, signal);
    const parts = [];
    for (let pos = 0; pos < info.size;) {
      const bytes = await chunk(info, pos, signal);
      parts.push(bytes);
      pos += bytes.length;
    }
    return new Blob(parts, { type: info.type });
  }

  // Conservative fast path for silent, fragmented AVC backgrounds. Other
  // containers (including ordinary MP4) stay on the native file path.
  function fragmentedCodec(bytes) {
    const header = new TextDecoder('latin1').decode(bytes);
    const i = header.indexOf('avcC') + 5;
    if (!header.includes('mvex') || !header.includes('avc1') ||
        header.includes('soun') || i < 5 || i + 3 > bytes.length) return null;
    const profile = Array.from(bytes.slice(i, i + 3), b => b.toString(16).padStart(2, '0')).join('');
    return 'video/mp4; codecs="avc1.' + profile + '"';
  }

  function stream(video, info, signal, first, codec, fallback) {
    const media = new MediaSource();
    const url = URL.createObjectURL(media);
    let buffer, offset = 0, running = false, failed = false;
    const fail = () => {
      if (signal.aborted || failed) return;
      failed = true;
      fallback();
    };
    async function fill() {
      if (running || failed || signal.aborted || !buffer || buffer.updating || media.readyState !== 'open') return;
      running = true;
      try {
        if (offset === info.size) {
          media.endOfStream();
          return;
        }
        const time = video.currentTime;
        const spans = buffer.buffered;
        if (spans.length) {
          if (time - spans.start(0) > 18) {
            buffer.remove(0, time - 6);
            return;
          }
          if (spans.end(spans.length - 1) - time > 8 || (video.paused && time > 0)) return;
        }
        const part = offset ? await chunk(info, offset, signal) : first;
        signal.throwIfAborted();
        buffer.appendBuffer(part);
        offset += part.length;
      } catch { fail(); }
      finally { running = false; }
    }
    media.addEventListener('sourceopen', () => {
      try {
        buffer = media.addSourceBuffer(codec);
        buffer.addEventListener('updateend', fill, { signal });
        buffer.addEventListener('error', fail, { signal });
        fill();
      } catch { fail(); }
    }, { signal, once: true });
    video.addEventListener('timeupdate', fill, { signal });
    video.addEventListener('play', fill, { signal });
    video.addEventListener('error', fail, { signal });
    video.addEventListener('ended', fallback, { signal, once: true });
    video.loop = false;
    return url;
  }
  async function source(element, info, signal, forceFile, fallback) {
    if (info.kind === 'image') return URL.createObjectURL(await image(info, signal));
    if (!forceFile && info.type === 'video/mp4' && window.MediaSource) {
      const first = await chunk(info, 0, signal);
      const codec = fragmentedCodec(first);
      if (codec && MediaSource.isTypeSupported(codec)) {
        return stream(element, info, signal, first, codec, fallback);
      }
    }
    return URL.createObjectURL(await nativeFile(info, signal));
  }

  return {
    receive, source, input: id => inputs.get(id),
    send: (action, payload) => request(action, payload, action === 'account' ? 420000 :
      ['choose', 'tokens', 'transfer'].includes(action) || (action === 'library' && ['folder', 'files'].includes(payload?.op)) ?
        125000 : action === 'doctor' ? 45000 : action === 'library' && payload?.op === 'thumb' ? 20000 : 10000),
    close() {
      closed = true;
      inputs.clear();
      for (const id of Object.keys(own)) receive(id, false);
    }
  };
}
