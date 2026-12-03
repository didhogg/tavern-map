'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Content is addressed by the SHA-256 of its uncompressed bytes and served
// uncompressed; on disk it is compressed (zstd where Node provides it, otherwise
// gzip). The file suffix says how: `<id>.zst`, `<id>.gz`, or `<id>` (stored as is,
// e.g. files written before compression or too small to gain).
const ZSTD = typeof zlib.zstdCompressSync === 'function';
const MIN_COMPRESS = 512;

function pack(buf) {
  if (buf.length < MIN_COMPRESS) return { data: buf, ext: '' };
  const data = ZSTD
    ? zlib.zstdCompressSync(buf, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })
    : zlib.gzipSync(buf, { level: 6 });
  return data.length < buf.length ? { data, ext: ZSTD ? '.zst' : '.gz' } : { data: buf, ext: '' };
}

function unpack(file, data) {
  if (file.endsWith('.zst')) return zlib.zstdDecompressSync(data);
  if (file.endsWith('.gz')) return zlib.gunzipSync(data);
  return data;
}

// Writes packed bytes (pack()) of content `id` under the content directory unless
// the file is already there (content-addressed: same id, same bytes). For the save
// worker, which has no database: the main thread registers the row (register()).
// Returns the path relative to the data directory.
function writePackedFile({ contentDir, dataDir }, id, packed) {
  if (!/^[0-9a-f]{64}$/.test(String(id || '')) || !['', '.zst', '.gz'].includes(packed.ext)) throw new Error('invalid packed content');
  const dir = path.join(contentDir, id.slice(0, 2));
  const file = path.join(dir, `${id}${packed.ext}`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, packed.data);
    fs.renameSync(tmp, file);
  }
  return path.relative(dataDir, file);
}

class ContentStore {
  constructor(config, db, options = {}) {
    this.config = config;
    this.db = db;
    this.dir = config.contentDir;
    this.log = options.log || (() => {});
    fs.mkdirSync(this.dir, { recursive: true });
    this.insert = this.db.prepare(
      'INSERT OR IGNORE INTO content(content_id, length, content_type, source, created_at, path) VALUES(?, ?, ?, ?, ?, ?)'
    );
    this.select = this.db.prepare('SELECT * FROM content WHERE content_id = ?');
  }

  put(data, { contentType = 'application/octet-stream', source = null } = {}) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    const id = sha256(buf);
    const existing = this.select.get(id);
    if (existing) {
      if (Number(existing.length) !== buf.length) {
        throw new Error(`content hash collision or truncated file for ${id}`);
      }
      return { contentId: id, length: buf.length, contentType: existing.content_type, path: existing.path };
    }
    const shard = id.slice(0, 2);
    const dir = path.join(this.dir, shard);
    fs.mkdirSync(dir, { recursive: true });
    const packed = pack(buf);
    const file = path.join(dir, `${id}${packed.ext}`);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, packed.data);
    fs.renameSync(tmp, file);
    this.insert.run(id, buf.length, contentType, source, new Date().toISOString(), path.relative(this.config.dataDir, file));
    return { contentId: id, length: buf.length, contentType, path: path.relative(this.config.dataDir, file) };
  }

  // Content already compressed elsewhere (the save worker): `data` is what pack()
  // returned for bytes of the given id and length.
  putPacked({ id, length, ext, data }, { contentType = 'application/octet-stream', source = null } = {}) {
    if (!/^[0-9a-f]{64}$/.test(String(id || '')) || !['', '.zst', '.gz'].includes(ext)) throw new Error('invalid packed content');
    const existing = this.select.get(id);
    if (existing) {
      if (Number(existing.length) !== Number(length)) throw new Error(`content hash collision or truncated file for ${id}`);
      return { contentId: id, length: Number(length), contentType: existing.content_type, path: existing.path };
    }
    const dir = path.join(this.dir, id.slice(0, 2));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}${ext}`);
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, Buffer.isBuffer(data) ? data : Buffer.from(data.buffer || data, data.byteOffset || 0, data.byteLength));
    fs.renameSync(tmp, file);
    this.insert.run(id, Number(length), contentType, source, new Date().toISOString(), path.relative(this.config.dataDir, file));
    return { contentId: id, length: Number(length), contentType, path: path.relative(this.config.dataDir, file) };
  }

  // A file another thread wrote with writePackedFile().
  register({ id, length, path: rel }, { contentType = 'application/octet-stream', source = null } = {}) {
    const existing = this.select.get(id);
    if (existing) {
      if (Number(existing.length) !== Number(length)) throw new Error(`content hash collision or truncated file for ${id}`);
      return { contentId: id, length: Number(length), contentType: existing.content_type, path: existing.path };
    }
    if (!fs.existsSync(path.join(this.config.dataDir, rel))) throw new Error(`content file missing for ${id}`);
    this.insert.run(id, Number(length), contentType, source, new Date().toISOString(), rel);
    return { contentId: id, length: Number(length), contentType, path: rel };
  }

  // Content as the save worker hands it over: written already (path) or packed (data).
  putFromWorker(c, metadata) {
    return c.path ? this.register(c, metadata) : this.putPacked(c, metadata);
  }

  putText(text, metadata = {}) {
    return this.put(Buffer.from(text, 'utf8'), { ...metadata, contentType: metadata.contentType || 'text/plain; charset=utf-8' });
  }

  putJson(value, metadata = {}) {
    return this.put(JSON.stringify(value), { ...metadata, contentType: metadata.contentType || 'application/json; charset=utf-8' });
  }

  get(contentId) {
    if (!/^[0-9a-f]{64}$/i.test(String(contentId || ''))) return null;
    const row = this.select.get(String(contentId).toLowerCase());
    if (!row) return null;
    const file = path.join(this.config.dataDir, row.path);
    if (!fs.existsSync(file)) return { ...row, missing: true, file };
    const st = fs.statSync(file);
    return { ...row, file, size: st.size, compressed: file.endsWith('.zst') || file.endsWith('.gz') };
  }

  read(contentId) {
    const meta = this.get(contentId);
    if (!meta || meta.missing) return null;
    return unpack(meta.file, fs.readFileSync(meta.file));
  }

  // Uncompressed bytes as a stream (for serving the whole content).
  stream(meta) {
    const raw = fs.createReadStream(meta.file);
    const inflate = meta.file.endsWith('.zst') ? zlib.createZstdDecompress() : meta.file.endsWith('.gz') ? zlib.createGunzip() : null;
    if (!inflate) return raw;
    raw.on('error', (e) => inflate.destroy(e));
    return raw.pipe(inflate);
  }

  readRange(contentId, start, endInclusive) {
    const meta = this.get(contentId);
    if (!meta || meta.missing) return null;
    const length = Number(meta.length);
    if (!Number.isSafeInteger(start) || start < 0 || start >= length) return null;
    let end = endInclusive;
    if (!Number.isSafeInteger(end) || end >= length) end = length - 1;
    if (end < start) return null;
    if (meta.compressed) {
      const all = unpack(meta.file, fs.readFileSync(meta.file));
      return { meta, data: all.subarray(start, end + 1), start, end, length };
    }
    const size = end - start + 1;
    const buf = Buffer.allocUnsafe(size);
    const fd = fs.openSync(meta.file, 'r');
    try {
      let read = 0;
      while (read < size) {
        const n = fs.readSync(fd, buf, read, size - read, start + read);
        if (n <= 0) break;
        read += n;
      }
      return { meta, data: buf.subarray(0, read), start, end, length };
    } finally {
      fs.closeSync(fd);
    }
  }
}

module.exports = { ContentStore, sha256, pack, unpack, writePackedFile };
