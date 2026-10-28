/* Unified archive reader.
 *   isArchiveName(name)  -> boolean
 *   open(blob, name)     -> Promise<{ format, entries, read(entry) -> Promise<ArrayBuffer> }>
 * entry = { name, isDir, size, symlink, encrypted, mtime }
 * Formats: zip, 7z (LZMA, LZMA2, BZip2, Deflate, Copy + BCJ/Delta filters),
 * tar, tar.gz / tgz, tar.bz2 / tbz2, tar.xz / txz and single-file gz / bz2 / xz. */
(function (root) {
  'use strict';

  var C = root.PATHIFY_CODECS || (typeof require !== 'undefined' ? require('./codecs.js') : null);
  var Z = root.PATHIFY_ZIP || (typeof require !== 'undefined' ? require('./zip.js') : null);
  var fail = C.fail;

  var NAME_RE = /\.(zip|7z|tar|tgz|tbz2?|txz|gz|bz2|xz)$/i;
  function isArchiveName(name) { return NAME_RE.test(String(name || '')); }

  function bytesOf(blob, a, b) {
    return blob.slice(a, b).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  function toBuffer(u8) {
    return u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength ? u8.buffer : u8.slice().buffer;
  }

  function utf8(bytes) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch (e) { return new TextDecoder('windows-1252').decode(bytes); }
  }

  /* ================= TAR ================= */
  function tarNum(b, off, len) {
    if (b[off] & 0x80) {                       // base-256 (GNU)
      var v = b[off] & 0x7f;
      for (var i = 1; i < len; i++) v = v * 256 + b[off + i];
      return v;
    }
    var s = '';
    for (var k = 0; k < len; k++) {
      var c = b[off + k];
      if (c === 0 || c === 32) { if (s) break; else continue; }
      s += String.fromCharCode(c);
    }
    return s ? parseInt(s, 8) || 0 : 0;
  }

  function cstr(b, off, len) {
    var e = off;
    while (e < off + len && b[e] !== 0) e++;
    return utf8(b.subarray(off, e));
  }

  function tarChecksumOk(h) {
    var stored = tarNum(h, 148, 8);
    var sum = 0;
    for (var i = 0; i < 512; i++) sum += (i >= 148 && i < 156) ? 32 : h[i];
    return sum === stored;
  }

  function looksLikeTar(h) {
    if (!h || h.length < 512) return false;
    var allZero = true;
    for (var i = 0; i < 512; i++) if (h[i]) { allZero = false; break; }
    return !allZero && tarChecksumOk(h);
  }

  function parsePax(bytes) {
    var out = {};
    var p = 0;
    while (p < bytes.length) {
      var sp = p;
      while (sp < bytes.length && bytes[sp] !== 32) sp++;
      var len = parseInt(utf8(bytes.subarray(p, sp)), 10);
      if (!len || len < 0) break;
      var rec = utf8(bytes.subarray(sp + 1, p + len - 1));
      var eq = rec.indexOf('=');
      if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
      p += len;
    }
    return out;
  }

  // src = { size, read(off, len) -> Promise<Uint8Array> }
  async function readTar(src) {
    var entries = [];
    var off = 0;
    var longName = null, pax = null;
    while (off + 512 <= src.size) {
      var h = await src.read(off, 512);
      var zero = true;
      for (var z = 0; z < 512; z++) if (h[z]) { zero = false; break; }
      if (zero) break;
      if (!tarChecksumOk(h)) {
        if (!entries.length) throw fail('This is not a valid TAR archive.');
        throw fail('The TAR archive is damaged near byte ' + off + '.');
      }
      var type = String.fromCharCode(h[156] || 48);
      var size = tarNum(h, 124, 12);
      var dataOff = off + 512;
      var next = dataOff + Math.ceil(size / 512) * 512;

      if (type === 'L' || type === 'K' || type === 'x' || type === 'g') {
        var meta = await src.read(dataOff, size);
        if (type === 'L') longName = cstr(meta, 0, meta.length);
        else if (type === 'x') pax = parsePax(meta);
        off = next;
        continue;
      }

      var name = cstr(h, 0, 100);
      var magic = String.fromCharCode(h[257], h[258], h[259], h[260], h[261]);
      if (magic === 'ustar') {
        var prefix = cstr(h, 345, 155);
        if (prefix) name = prefix + '/' + name;
      }
      var mtime = tarNum(h, 136, 12) * 1000;
      if (longName != null) name = longName;
      if (pax) {
        if (pax.path) name = pax.path;
        if (pax.size) size = parseInt(pax.size, 10) || size;
        if (pax.mtime) mtime = Math.round(parseFloat(pax.mtime) * 1000) || mtime;
        next = dataOff + Math.ceil(size / 512) * 512;
      }
      longName = null; pax = null;

      var isDir = type === '5' || name.charAt(name.length - 1) === '/';
      var regular = type === '0' || type === '\0' || type === '7' || type === '5';
      var isLink = type === '2' || type === '1';
      if (regular || isLink) {
        entries.push({
          name: name, isDir: isDir, size: isDir ? 0 : size, mtime: mtime || Date.now(),
          symlink: isLink, encrypted: false, offset: dataOff
        });
      }
      off = next;
    }
    return {
      entries: entries,
      read: function (e) {
        if (!e.size) return Promise.resolve(new ArrayBuffer(0));
        return src.read(e.offset, e.size).then(toBuffer);
      }
    };
  }

  function memSource(u8) {
    return {
      size: u8.length,
      read: function (off, len) { return Promise.resolve(u8.subarray(off, off + len)); }
    };
  }

  function blobSource(blob) {
    return { size: blob.size, read: function (off, len) { return bytesOf(blob, off, off + len); } };
  }

  /* ---- decoded single stream (gz / bz2 / xz): tar inside, or one plain file ---- */
  async function fromDecoded(u8, fileName, format) {
    if (u8.length >= 512 && looksLikeTar(u8.subarray(0, 512))) {
      var t = await readTar(memSource(u8));
      t.format = format;
      return t;
    }
    var base = String(fileName || 'file').replace(/\.(gz|bz2|xz)$/i, '') || 'file';
    var entry = { name: base, isDir: false, size: u8.length, mtime: Date.now(), symlink: false, encrypted: false };
    return {
      format: format,
      entries: [entry],
      read: function () { return Promise.resolve(toBuffer(u8)); }
    };
  }

  /* ================= XZ ================= */
  function xzVarint(b, st) {
    var v = 0, mul = 1;
    for (var i = 0; i < 9; i++) {
      if (st.p >= b.length) throw fail('XZ data is truncated.');
      var c = b[st.p++];
      v += (c & 0x7f) * mul;
      if (!(c & 0x80)) return v;
      mul *= 128;
    }
    throw fail('XZ data is corrupt.');
  }

  function applyFilter(id, props, data) {
    var start = 0;
    if (props && props.length >= 4 && id !== 0x03) {
      start = (props[0] | (props[1] << 8) | (props[2] << 16) | (props[3] << 24)) >>> 0;
    }
    switch (id) {
      case 0x03: return C.delta(data, (props && props.length ? props[0] : 0) + 1);
      case 0x04: return C.bcjX86(data, start);
      case 0x05: return C.bcjPpc(data, start);
      case 0x07: return C.bcjArm(data, start);
      case 0x08: return C.bcjArmT(data, start);
      case 0x09: return C.bcjSparc(data, start);
      default: throw fail('This archive uses a filter that is not supported (id ' + id + ').');
    }
  }

  function xzDecode(buf) {
    var checkSizes = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64];
    var parts = [];
    var p = 0;
    while (p < buf.length) {
      if (parts.length) {
        while (p < buf.length && buf[p] === 0) p++;
        if (p >= buf.length) break;
      }
      if (buf[p] !== 0xfd || buf[p + 1] !== 0x37 || buf[p + 2] !== 0x7a || buf[p + 3] !== 0x58 ||
          buf[p + 4] !== 0x5a || buf[p + 5] !== 0x00) {
        if (parts.length) break;
        throw fail('This is not a valid XZ file.');
      }
      var s = p;
      var checkSize = checkSizes[buf[p + 7] & 0x0f];
      p += 12;
      for (;;) {
        if (p >= buf.length) throw fail('XZ data is truncated.');
        var hs = buf[p];
        if (hs === 0) break;
        var blockStart = p;
        var headerSize = (hs + 1) * 4;
        var bflags = buf[p + 1];
        var nFilters = (bflags & 3) + 1;
        var st = { p: p + 2 };
        var csize = (bflags & 0x40) ? xzVarint(buf, st) : -1;
        var usize = (bflags & 0x80) ? xzVarint(buf, st) : 0;
        var filters = [];
        for (var i = 0; i < nFilters; i++) {
          var fid = xzVarint(buf, st);
          var psz = xzVarint(buf, st);
          filters.push({ id: fid, props: buf.subarray(st.p, st.p + psz) });
          st.p += psz;
        }
        p = blockStart + headerSize;
        if (filters[nFilters - 1].id !== 0x21) throw fail('This XZ file uses an unsupported compressor.');
        var res = C.lzma2Decode(buf, usize, p);
        var data = res.data;
        p += csize >= 0 ? csize : res.consumed;
        for (i = nFilters - 2; i >= 0; i--) data = applyFilter(filters[i].id, filters[i].props, data);
        p = blockStart + Math.ceil((p - blockStart) / 4) * 4;
        p += checkSize;
        parts.push(data);
      }
      // index
      p++;
      var st2 = { p: p };
      var nrec = xzVarint(buf, st2);
      for (i = 0; i < nrec * 2; i++) xzVarint(buf, st2);
      p = s + Math.ceil((st2.p - s) / 4) * 4;
      p += 4;      // index CRC32
      p += 12;     // stream footer
    }
    if (!parts.length) throw fail('This is not a valid XZ file.');
    if (parts.length === 1) return parts[0];
    var total = 0;
    parts.forEach(function (x) { total += x.length; });
    var all = new Uint8Array(total);
    var o = 0;
    parts.forEach(function (x) { all.set(x, o); o += x.length; });
    return all;
  }

  /* ================= 7Z ================= */
  function Reader(b, p) { this.b = b; this.p = p || 0; }
  Reader.prototype.u8 = function () {
    if (this.p >= this.b.length) throw fail('The 7z header is truncated.');
    return this.b[this.p++];
  };
  Reader.prototype.u32 = function () {
    var b = this.b, p = this.p;
    if (p + 4 > b.length) throw fail('The 7z header is truncated.');
    this.p += 4;
    return (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16) | (b[p + 3] << 24)) >>> 0;
  };
  Reader.prototype.u64 = function () {
    var lo = this.u32(), hi = this.u32();
    return hi * 4294967296 + lo;
  };
  Reader.prototype.num = function () {
    var first = this.u8(), mask = 0x80, value = 0;
    for (var i = 0; i < 8; i++) {
      if ((first & mask) === 0) return value + (first & (mask - 1)) * Math.pow(2, 8 * i);
      value += this.u8() * Math.pow(2, 8 * i);
      mask >>= 1;
    }
    return value;
  };
  Reader.prototype.bytes = function (n) {
    if (this.p + n > this.b.length) throw fail('The 7z header is truncated.');
    var out = this.b.subarray(this.p, this.p + n);
    this.p += n;
    return out;
  };
  Reader.prototype.bits = function (n) {
    var out = new Array(n), cur = 0, mask = 0;
    for (var i = 0; i < n; i++) {
      if (!mask) { cur = this.u8(); mask = 0x80; }
      out[i] = (cur & mask) !== 0;
      mask >>= 1;
    }
    return out;
  };
  Reader.prototype.bits2 = function (n) {
    if (this.u8()) { var all = new Array(n); for (var i = 0; i < n; i++) all[i] = true; return all; }
    return this.bits(n);
  };

  function hex(bytes) {
    var s = '';
    for (var i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
    return s;
  }

  function readFolder(r) {
    var nc = r.num();
    if (nc < 1 || nc > 32) throw fail('The 7z header is corrupt.');
    var coders = [], nIn = 0, nOut = 0;
    for (var i = 0; i < nc; i++) {
      var flag = r.u8();
      if (flag & 0x80) throw fail('This 7z archive uses an unsupported feature.');
      var id = hex(r.bytes(flag & 0x0f));
      var ci = 1, co = 1;
      if (flag & 0x10) { ci = r.num(); co = r.num(); }
      var props = (flag & 0x20) ? r.bytes(r.num()) : null;
      coders.push({ id: id, nIn: ci, nOut: co, props: props, inStart: nIn, outStart: nOut });
      nIn += ci; nOut += co;
    }
    var nBind = nOut - 1, bind = [];
    for (i = 0; i < nBind; i++) bind.push({ inIndex: r.num(), outIndex: r.num() });
    var nPacked = nIn - nBind, packed = [];
    if (nPacked === 1) {
      for (i = 0; i < nIn; i++) {
        var bound = false;
        for (var k = 0; k < bind.length; k++) if (bind[k].inIndex === i) bound = true;
        if (!bound) { packed.push(i); break; }
      }
    } else {
      for (i = 0; i < nPacked; i++) packed.push(r.num());
    }
    return { coders: coders, bind: bind, packed: packed, nIn: nIn, nOut: nOut, unpackSizes: [], crc: null };
  }

  function readStreamsInfo(r) {
    var si = { packPos: 0, packSizes: [], folders: [], numUnpack: [], subs: null };
    for (;;) {
      var id = r.u8();
      if (id === 0x00) break;
      if (id === 0x06) {
        si.packPos = r.num();
        var n = r.num();
        for (;;) {
          var t = r.u8();
          if (t === 0) break;
          if (t === 0x09) { for (var i = 0; i < n; i++) si.packSizes.push(r.num()); }
          else if (t === 0x0a) { var d = r.bits2(n); for (i = 0; i < n; i++) if (d[i]) r.u32(); }
          else throw fail('The 7z header is corrupt.');
        }
      } else if (id === 0x07) {
        if (r.u8() !== 0x0b) throw fail('The 7z header is corrupt.');
        var nf = r.num();
        if (r.u8() !== 0) throw fail('This 7z archive uses an unsupported feature.');
        for (i = 0; i < nf; i++) si.folders.push(readFolder(r));
        if (r.u8() !== 0x0c) throw fail('The 7z header is corrupt.');
        si.folders.forEach(function (f) { for (var j = 0; j < f.nOut; j++) f.unpackSizes.push(r.num()); });
        for (;;) {
          t = r.u8();
          if (t === 0) break;
          if (t === 0x0a) {
            d = r.bits2(nf);
            for (i = 0; i < nf; i++) if (d[i]) si.folders[i].crc = r.u32();
          } else throw fail('The 7z header is corrupt.');
        }
      } else if (id === 0x08) {
        readSubStreams(r, si);
      } else {
        throw fail('The 7z header is corrupt.');
      }
    }
    return si;
  }

  function folderSize(f) {
    for (var o = 0; o < f.nOut; o++) {
      var bound = false;
      for (var k = 0; k < f.bind.length; k++) if (f.bind[k].outIndex === o) bound = true;
      if (!bound) return { out: o, size: f.unpackSizes[o] };
    }
    throw fail('The 7z header is corrupt.');
  }

  function readSubStreams(r, si) {
    var nf = si.folders.length, i, t;
    for (i = 0; i < nf; i++) si.numUnpack[i] = 1;
    t = r.u8();
    if (t === 0x0d) {
      for (i = 0; i < nf; i++) si.numUnpack[i] = r.num();
      t = r.u8();
    }
    var subs = [];
    for (i = 0; i < nf; i++) {
      var n = si.numUnpack[i];
      if (!n) continue;
      var total = folderSize(si.folders[i]).size, sum = 0, off = 0;
      for (var j = 0; j < n - 1; j++) {
        if (t !== 0x09) throw fail('The 7z header is corrupt.');
        var s = r.num();
        subs.push({ folder: i, offset: off, size: s, crc: null });
        off += s; sum += s;
      }
      subs.push({ folder: i, offset: off, size: total - sum, crc: null });
    }
    if (t === 0x09) t = r.u8();
    var need = [];
    subs.forEach(function (s) {
      var f = si.folders[s.folder];
      if (si.numUnpack[s.folder] === 1 && f.crc != null) s.crc = f.crc;
      else need.push(s);
    });
    while (t !== 0) {
      if (t === 0x0a) {
        var d = r.bits2(need.length);
        for (i = 0; i < need.length; i++) if (d[i]) need[i].crc = r.u32();
      } else throw fail('The 7z header is corrupt.');
      t = r.u8();
    }
    si.subs = subs;
  }

  async function runCoder(coder, inputs, size) {
    var id = coder.id, p = coder.props;
    var inp = inputs[0];
    switch (id) {
      case '00': return inp;
      case '21': return C.lzma2Decode(inp, size, 0).data;
      case '030101':
        if (!p || p.length < 5) throw fail('The 7z header is corrupt.');
        return C.lzmaDecode(p, inp, size);
      case '03': return C.delta(inp, (p && p.length ? p[0] : 0) + 1);
      case '04': case '03030103': return C.bcjX86(inp, 0);
      case '05': case '03030205': return C.bcjPpc(inp, 0);
      case '07': case '03030501': return C.bcjArm(inp, 0);
      case '08': case '03030701': return C.bcjArmT(inp, 0);
      case '09': case '03030805': return C.bcjSparc(inp, 0);
      case '040108': return C.inflateRaw(inp);
      case '040202': return C.bunzip2(inp);
      case '06f10701': throw fail('This 7z archive is encrypted. Encrypted archives cannot be extracted.');
      case '030401': throw fail('This 7z archive uses PPMd compression, which is not supported.');
      case '0303011b': throw fail('This 7z archive uses BCJ2, which is not supported.');
      default: throw fail('This 7z archive uses an unsupported method (' + id + ').');
    }
  }

  async function decodeFolder(blob, si, fi) {
    var f = si.folders[fi];
    var packIdx = 0, pos = 32 + si.packPos;
    for (var k = 0; k < fi; k++) {
      var np = si.folders[k].packed.length;
      for (var q = 0; q < np; q++) pos += si.packSizes[packIdx++];
    }
    var packs = [];
    for (k = 0; k < f.packed.length; k++) {
      var sz = si.packSizes[packIdx++];
      packs.push(await bytesOf(blob, pos, pos + sz));
      pos += sz;
    }

    async function decodeOut(outIdx) {
      var coder = null;
      for (var c = 0; c < f.coders.length; c++) {
        var cd = f.coders[c];
        if (outIdx >= cd.outStart && outIdx < cd.outStart + cd.nOut) { coder = cd; break; }
      }
      if (!coder || coder.nOut !== 1) throw fail('This 7z archive uses an unsupported method (' + (coder ? coder.id : '?') + ').');
      var inputs = [];
      for (var i = 0; i < coder.nIn; i++) {
        var inIdx = coder.inStart + i, bp = null;
        for (var b = 0; b < f.bind.length; b++) if (f.bind[b].inIndex === inIdx) bp = f.bind[b];
        if (bp) inputs.push(await decodeOut(bp.outIndex));
        else {
          var pi = f.packed.indexOf(inIdx);
          if (pi < 0) throw fail('The 7z header is corrupt.');
          inputs.push(packs[pi]);
        }
      }
      return runCoder(coder, inputs, f.unpackSizes[outIdx]);
    }

    var main = folderSize(f);
    var data = await decodeOut(main.out);
    if (data.length !== main.size) throw fail('The 7z data is corrupt (size mismatch).');
    if (f.crc != null && C.crc32(data) !== f.crc) throw fail('The 7z data is corrupt (CRC mismatch).');
    return data;
  }

  function filetimeToMs(lo, hi) {
    var ms = (hi * 4294967296 + lo) / 10000 - 11644473600000;
    return isFinite(ms) && ms > 0 ? ms : Date.now();
  }

  function readFilesInfo(r) {
    var n = r.num();
    var emptyStream = null, emptyFile = null, names = [], mtimes = null, attrs = null;
    for (;;) {
      var type = r.num();
      if (type === 0) break;
      var size = r.num();
      var end = r.p + size;
      if (type === 0x0e) {
        emptyStream = r.bits(n);
      } else if (type === 0x0f) {
        var ne = 0;
        for (var i = 0; i < n; i++) if (emptyStream && emptyStream[i]) ne++;
        emptyFile = r.bits(ne);
      } else if (type === 0x11) {
        if (r.u8()) throw fail('This 7z archive uses an unsupported feature.');
        var raw = r.b.subarray(r.p, end);
        var dec = new TextDecoder('utf-16le');
        var s = 0;
        for (var o = 0; o + 1 < raw.length && names.length < n; o += 2) {
          if (raw[o] === 0 && raw[o + 1] === 0) { names.push(dec.decode(raw.subarray(s, o))); s = o + 2; }
        }
      } else if (type === 0x14) {
        var def = r.bits2(n);
        if (r.u8()) throw fail('This 7z archive uses an unsupported feature.');
        mtimes = [];
        for (i = 0; i < n; i++) { if (def[i]) { var lo = r.u32(), hi = r.u32(); mtimes[i] = filetimeToMs(lo, hi); } }
      } else if (type === 0x15) {
        def = r.bits2(n);
        if (r.u8()) throw fail('This 7z archive uses an unsupported feature.');
        attrs = [];
        for (i = 0; i < n; i++) if (def[i]) attrs[i] = r.u32();
      }
      r.p = end;
    }
    if (names.length !== n) throw fail('The 7z header is corrupt (file names).');
    return { n: n, emptyStream: emptyStream, emptyFile: emptyFile, names: names, mtimes: mtimes, attrs: attrs };
  }

  async function open7z(blob) {
    var head = await bytesOf(blob, 0, 32);
    var sig = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c];
    for (var i = 0; i < 6; i++) if (head[i] !== sig[i]) throw fail('This file is not a valid 7z archive.');
    var hr = new Reader(head, 12);
    var nextOff = hr.u64(), nextSize = hr.u64();
    if (!nextSize) return { format: '7z', entries: [], read: function () { return Promise.resolve(new ArrayBuffer(0)); } };
    if (32 + nextOff + nextSize > blob.size) throw fail('The 7z archive is truncated.');
    var hdr = await bytesOf(blob, 32 + nextOff, 32 + nextOff + nextSize);

    var r, guard = 0;
    for (;;) {
      if (++guard > 4) throw fail('The 7z header is corrupt.');
      r = new Reader(hdr);
      var id = r.u8();
      if (id === 0x01) break;
      if (id !== 0x17) throw fail('The 7z header is corrupt.');
      var esi = readStreamsInfo(r);
      if (!esi.folders.length) throw fail('The 7z header is corrupt.');
      hdr = await decodeFolder(blob, esi, 0);
    }

    var si = { packPos: 0, packSizes: [], folders: [], numUnpack: [], subs: [] };
    var files = null;
    for (;;) {
      id = r.u8();
      if (id === 0x00) break;
      if (id === 0x02) { for (;;) { var t = r.u8(); if (t === 0) break; r.bytes(r.num()); } }
      else if (id === 0x03) throw fail('This 7z archive uses an unsupported feature.');
      else if (id === 0x04) si = readStreamsInfo(r);
      else if (id === 0x05) files = readFilesInfo(r);
      else throw fail('The 7z header is corrupt.');
    }
    if (!files) return { format: '7z', entries: [], read: function () { return Promise.resolve(new ArrayBuffer(0)); } };
    if (!si.subs) {
      si.subs = [];
      si.folders.forEach(function (f, fi) { si.subs.push({ folder: fi, offset: 0, size: folderSize(f).size, crc: f.crc }); });
    }

    var encryptedFolder = si.folders.map(function (f) {
      return f.coders.some(function (c) { return c.id === '06f10701'; });
    });

    var entries = [], subIdx = 0, emptyIdx = 0;
    for (i = 0; i < files.n; i++) {
      var attr = files.attrs && files.attrs[i] != null ? files.attrs[i] : null;
      var isEmptyStream = files.emptyStream ? files.emptyStream[i] : false;
      var e = {
        name: files.names[i].replace(/\\/g, '/'),
        isDir: false, size: 0,
        mtime: files.mtimes && files.mtimes[i] ? files.mtimes[i] : Date.now(),
        symlink: attr != null && (((attr & 0x8000) !== 0 && ((attr >>> 16) & 0xf000) === 0xa000) || (attr & 0x400) !== 0),
        encrypted: false, sub: null
      };
      if (isEmptyStream) {
        var isFile = files.emptyFile ? files.emptyFile[emptyIdx] : false;
        emptyIdx++;
        e.isDir = !isFile;
      } else {
        var sub = si.subs[subIdx++];
        if (!sub) throw fail('The 7z header is corrupt (missing data stream).');
        e.size = sub.size; e.sub = sub;
        e.encrypted = !!encryptedFolder[sub.folder];
      }
      if (attr != null && (attr & 0x10) && isEmptyStream) e.isDir = true;
      entries.push(e);
    }

    var cache = { fi: -1, data: null };
    return {
      format: '7z',
      entries: entries,
      read: async function (e) {
        if (!e.sub || !e.size) return new ArrayBuffer(0);
        if (cache.fi !== e.sub.folder) {
          cache.data = null;                       // free the previous solid block first
          cache.data = await decodeFolder(blob, si, e.sub.folder);
          cache.fi = e.sub.folder;
        }
        var out = cache.data.slice(e.sub.offset, e.sub.offset + e.size);
        if (e.sub.crc != null && C.crc32(out) !== e.sub.crc) {
          throw fail('"' + e.name + '" is corrupt (CRC mismatch).');
        }
        return out.buffer;
      }
    };
  }

  /* ================= dispatcher ================= */
  function sniff(head, name) {
    var n = String(name || '').toLowerCase();
    if (head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5 || head[2] === 7)) return 'zip';
    if (head[0] === 0x37 && head[1] === 0x7a && head[2] === 0xbc && head[3] === 0xaf) return '7z';
    if (head[0] === 0x1f && head[1] === 0x8b) return 'gz';
    if (head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68) return 'bz2';
    if (head[0] === 0xfd && head[1] === 0x37 && head[2] === 0x7a && head[3] === 0x58 && head[4] === 0x5a) return 'xz';
    if (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) return 'rar';
    if (/\.tar$/.test(n)) return 'tar';
    if (/\.zip$/.test(n)) return 'zip';
    return 'tar-guess';
  }

  async function open(blob, name) {
    var head = await bytesOf(blob, 0, Math.min(blob.size, 512));
    var kind = sniff(head, name);
    if (kind === 'rar') throw fail('RAR archives are not supported. Re-pack it as .zip, .7z or .tar.gz.');
    if (kind === 'zip') {
      var entries = await Z.list(blob);
      return { format: 'zip', entries: entries, read: function (e) { return Z.read(blob, e); } };
    }
    if (kind === '7z') return open7z(blob);
    if (kind === 'tar' || (kind === 'tar-guess' && looksLikeTar(head))) {
      var t = await readTar(blobSource(blob));
      t.format = 'tar';
      return t;
    }
    if (kind === 'gz') {
      var gz = await C.gunzip(new Uint8Array(await blob.arrayBuffer()));
      return fromDecoded(gz, name, 'gz');
    }
    if (kind === 'bz2') {
      var bz = C.bunzip2(new Uint8Array(await blob.arrayBuffer()));
      return fromDecoded(bz, name, 'bz2');
    }
    if (kind === 'xz') {
      var xz = xzDecode(new Uint8Array(await blob.arrayBuffer()));
      return fromDecoded(xz, name, 'xz');
    }
    throw fail('This file is not a supported archive (zip, 7z, tar, tar.gz, tar.bz2, tar.xz, gz, bz2, xz).');
  }

  var api = { isArchiveName: isArchiveName, open: open, _xzDecode: xzDecode };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PATHIFY_ARCHIVE = api;
})(typeof self !== 'undefined' ? self : globalThis);
