/* Minimal dependency-free ZIP reader.
 * list(blob)        -> Promise<entry[]>   (reads only the central directory)
 * read(blob, entry) -> Promise<ArrayBuffer> (inflates one entry on demand)
 * Supports "stored" and "deflate" entries and ZIP64 archives. Uses the
 * browser's built-in DecompressionStream, so there is nothing to bundle. */
(function (root) {
  'use strict';

  var SIG_EOCD = 0x06054b50;
  var SIG_EOCD64 = 0x06064b50;
  var SIG_LOC64 = 0x07064b50;
  var SIG_CEN = 0x02014b50;
  var SIG_LOC = 0x04034b50;

  function fail(msg) {
    var e = new Error(msg);
    e.name = 'ZipError';
    return e;
  }

  function u64(v, o) {
    return v.getUint32(o + 4, true) * 4294967296 + v.getUint32(o, true);
  }

  function view(blob, a, b) {
    return blob.slice(a, b).arrayBuffer().then(function (buf) { return new DataView(buf); });
  }

  function decodeName(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) { return new TextDecoder('windows-1252').decode(bytes); }
  }

  function dosDate(date, time) {
    var d = new Date(((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0x0f) - 1, date & 0x1f,
      (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2);
    var t = d.getTime();
    return isNaN(t) ? Date.now() : t;
  }

  function list(blob) {
    var size = blob.size;
    if (size < 22) return Promise.reject(fail('This file is not a valid ZIP archive.'));
    var tailLen = Math.min(size, 22 + 65535);
    var tailStart = size - tailLen;
    var total, cdSize, cdOff;

    return view(blob, tailStart, size).then(function (tv) {
      var at = -1;
      for (var i = tailLen - 22; i >= 0; i--) {
        if (tv.getUint32(i, true) === SIG_EOCD) { at = i; break; }
      }
      if (at < 0) throw fail('This file is not a valid ZIP archive (no end-of-archive record).');
      total = tv.getUint16(at + 10, true);
      cdSize = tv.getUint32(at + 12, true);
      cdOff = tv.getUint32(at + 16, true);
      var abs = tailStart + at;
      if (total !== 0xffff && cdSize !== 0xffffffff && cdOff !== 0xffffffff) return null;
      if (abs < 20) throw fail('Invalid ZIP64 archive.');
      return view(blob, abs - 20, abs).then(function (lv) {
        if (lv.getUint32(0, true) !== SIG_LOC64) throw fail('Invalid ZIP64 archive.');
        var off64 = u64(lv, 8);
        return view(blob, off64, off64 + 56);
      }).then(function (zv) {
        if (zv.getUint32(0, true) !== SIG_EOCD64) throw fail('Invalid ZIP64 archive.');
        total = u64(zv, 32);
        cdSize = u64(zv, 40);
        cdOff = u64(zv, 48);
      });
    }).then(function () {
      return view(blob, cdOff, cdOff + cdSize);
    }).then(function (cd) {
      var out = [];
      var p = 0;
      while (out.length < total && p + 46 <= cd.byteLength) {
        if (cd.getUint32(p, true) !== SIG_CEN) throw fail('The ZIP directory is damaged.');
        var madeBy = cd.getUint16(p + 4, true) >> 8;
        var flags = cd.getUint16(p + 8, true);
        var method = cd.getUint16(p + 10, true);
        var time = cd.getUint16(p + 12, true);
        var date = cd.getUint16(p + 14, true);
        var csize = cd.getUint32(p + 20, true);
        var usize = cd.getUint32(p + 24, true);
        var nlen = cd.getUint16(p + 28, true);
        var elen = cd.getUint16(p + 30, true);
        var clen = cd.getUint16(p + 32, true);
        var ext = cd.getUint32(p + 38, true);
        var offset = cd.getUint32(p + 42, true);
        var name = decodeName(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen));

        if (csize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) {
          var q = p + 46 + nlen;
          var end = q + elen;
          while (q + 4 <= end) {
            var id = cd.getUint16(q, true);
            var len = cd.getUint16(q + 2, true);
            if (id === 0x0001) {
              var r = q + 4;
              if (usize === 0xffffffff) { usize = u64(cd, r); r += 8; }
              if (csize === 0xffffffff) { csize = u64(cd, r); r += 8; }
              if (offset === 0xffffffff) { offset = u64(cd, r); }
              break;
            }
            q += 4 + len;
          }
        }

        out.push({
          name: name,
          isDir: name.charAt(name.length - 1) === '/',
          size: usize,
          csize: csize,
          method: method,
          offset: offset,
          encrypted: (flags & 1) === 1,
          symlink: madeBy === 3 && ((ext >>> 16) & 0xf000) === 0xa000,
          mtime: dosDate(date, time)
        });
        p += 46 + nlen + elen + clen;
      }
      return out;
    });
  }

  function read(blob, entry) {
    if (entry.encrypted) return Promise.reject(fail('"' + entry.name + '" is encrypted and cannot be extracted.'));
    return view(blob, entry.offset, entry.offset + 30).then(function (lh) {
      if (lh.getUint32(0, true) !== SIG_LOC) throw fail('The ZIP entry "' + entry.name + '" is damaged.');
      var start = entry.offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
      var data = blob.slice(start, start + entry.csize);
      if (entry.method === 0) return data.arrayBuffer();
      if (entry.method === 8) {
        if (typeof DecompressionStream === 'undefined') {
          throw fail('This browser cannot decompress ZIP files (Chrome 103 or newer is required).');
        }
        var stream = data.stream().pipeThrough(new DecompressionStream('deflate-raw'));
        return new Response(stream).arrayBuffer();
      }
      throw fail('"' + entry.name + '" uses an unsupported compression method (' + entry.method + ').');
    });
  }

  var api = { list: list, read: read };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PATHIFY_ZIP = api;
})(typeof self !== 'undefined' ? self : globalThis);
