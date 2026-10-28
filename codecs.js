/* Dependency-free decoders used by archive.js (browser + node).
 *   lzmaDecode(props5, input, outSize)      -> Uint8Array
 *   lzma2Decode(input, sizeHint, startPos)  -> { data, consumed }
 *   bunzip2(bytes)                          -> Uint8Array
 *   inflateRaw(bytes) / gunzip(bytes)       -> Promise<Uint8Array>  (DecompressionStream)
 *   filters: bcjX86, bcjArm, bcjArmT, bcjPpc, bcjSparc, delta (all in place)
 *   crc32(bytes) */
(function (root) {
  'use strict';

  function fail(msg) {
    var e = new Error(msg);
    e.name = 'ArchiveError';
    return e;
  }

  /* ---------- growable output buffer ---------- */
  function Out(cap) { this.buf = new Uint8Array(Math.max(cap || 0, 1024)); this.len = 0; }
  Out.prototype.ensure = function (extra) {
    var need = this.len + extra;
    if (need <= this.buf.length) return;
    var n = Math.max(need, this.buf.length * 2);
    var b = new Uint8Array(n);
    b.set(this.buf.subarray(0, this.len));
    this.buf = b;
  };
  Out.prototype.result = function () {
    return this.buf.length === this.len ? this.buf : this.buf.slice(0, this.len);
  };

  /* ---------- CRC32 ---------- */
  var crcTable = null;
  function crc32(bytes, start, end) {
    if (!crcTable) {
      crcTable = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        crcTable[n] = c >>> 0;
      }
    }
    var crc = 0xffffffff;
    for (var i = start || 0, e = end == null ? bytes.length : end; i < e; i++) {
      crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /* ---------- LZMA ---------- */
  var O_ISMATCH = 0;
  var O_ISREP = O_ISMATCH + 192;
  var O_ISREPG0 = O_ISREP + 12;
  var O_ISREPG1 = O_ISREPG0 + 12;
  var O_ISREPG2 = O_ISREPG1 + 12;
  var O_ISREP0LONG = O_ISREPG2 + 12;
  var O_POSSLOT = O_ISREP0LONG + 192;
  var O_POSDEC = O_POSSLOT + 256;
  var O_ALIGN = O_POSDEC + 115;
  var O_LEN = O_ALIGN + 16;
  var O_REPLEN = O_LEN + 514;
  var O_LIT = O_REPLEN + 514;

  function Lzma() {
    this.lc = 0; this.lp = 0; this.pb = 0;
    this.probs = null;
    this.state = 0;
    this.rep0 = 0; this.rep1 = 0; this.rep2 = 0; this.rep3 = 0;
    this.buf = null; this.pos = 0; this.range = 0; this.code = 0;
  }

  Lzma.prototype.setProps = function (lc, lp, pb) {
    this.lc = lc; this.lp = lp; this.pb = pb;
    this.probs = new Uint16Array(O_LIT + (0x300 << (lc + lp)));
  };

  Lzma.prototype.resetState = function () {
    this.probs.fill(1024);
    this.state = 0;
    this.rep0 = 0; this.rep1 = 0; this.rep2 = 0; this.rep3 = 0;
  };

  Lzma.prototype.initRc = function (buf, pos) {
    if (pos + 5 > buf.length) throw fail('LZMA data is truncated.');
    if (buf[pos] !== 0) throw fail('LZMA data is corrupt.');
    this.buf = buf;
    this.code = ((buf[pos + 1] << 24) | (buf[pos + 2] << 16) | (buf[pos + 3] << 8) | buf[pos + 4]) >>> 0;
    this.range = 0xffffffff;
    this.pos = pos + 5;
  };

  Lzma.prototype.bit = function (i) {
    var probs = this.probs, p = probs[i], range = this.range, code = this.code, b;
    var bound = (range >>> 11) * p;
    if (code < bound) { range = bound; probs[i] = p + ((2048 - p) >> 5); b = 0; }
    else { range -= bound; code -= bound; probs[i] = p - (p >> 5); b = 1; }
    if (range < 16777216) {
      range = (range << 8) >>> 0;
      code = ((code << 8) | this.buf[this.pos++]) >>> 0;
    }
    this.range = range; this.code = code;
    return b;
  };

  Lzma.prototype.direct = function (n) {
    var range = this.range, code = this.code, res = 0;
    while (n-- > 0) {
      range = range >>> 1;
      var b = 0;
      if (code >= range) { code -= range; b = 1; }
      res = res * 2 + b;
      if (range < 16777216) {
        range = (range << 8) >>> 0;
        code = ((code << 8) | this.buf[this.pos++]) >>> 0;
      }
    }
    this.range = range; this.code = code;
    return res;
  };

  Lzma.prototype.tree = function (off, n) {
    var m = 1;
    for (var i = 0; i < n; i++) m = (m << 1) | this.bit(off + m);
    return m - (1 << n);
  };

  Lzma.prototype.revTree = function (off, n) {
    var m = 1, sym = 0;
    for (var i = 0; i < n; i++) {
      var b = this.bit(off + m);
      m = (m << 1) | b;
      sym |= b << i;
    }
    return sym;
  };

  Lzma.prototype.len = function (base, posState) {
    if (!this.bit(base)) return this.tree(base + 2 + (posState << 3), 3);
    if (!this.bit(base + 1)) return 8 + this.tree(base + 130 + (posState << 3), 3);
    return 16 + this.tree(base + 258, 8);
  };

  // Decodes until outEnd bytes exist. `dictStart` = out index of the last dictionary reset.
  Lzma.prototype.decodeRun = function (out, outPos, outEnd, dictStart) {
    var lc = this.lc, lpMask = (1 << this.lp) - 1, pbMask = (1 << this.pb) - 1;
    var state = this.state, rep0 = this.rep0, rep1 = this.rep1, rep2 = this.rep2, rep3 = this.rep3;
    var corrupt = 'LZMA data is corrupt.';

    while (outPos < outEnd) {
      var processed = outPos - dictStart;
      var posState = processed & pbMask;
      var st16 = (state << 4) + posState;

      if (!this.bit(O_ISMATCH + st16)) {
        var prev = processed > 0 ? out[outPos - 1] : 0;
        var lit = O_LIT + 0x300 * (((processed & lpMask) << lc) + (prev >> (8 - lc)));
        var sym = 1;
        if (state >= 7) {
          if (rep0 >= processed) throw fail(corrupt);
          var mb = out[outPos - rep0 - 1];
          do {
            var mbit = (mb >> 7) & 1;
            mb <<= 1;
            var b = this.bit(lit + ((1 + mbit) << 8) + sym);
            sym = (sym << 1) | b;
            if (mbit !== b) break;
          } while (sym < 0x100);
        }
        while (sym < 0x100) sym = (sym << 1) | this.bit(lit + sym);
        out[outPos++] = sym & 255;
        state = state < 4 ? 0 : (state < 10 ? state - 3 : state - 6);
        continue;
      }

      var len;
      if (!this.bit(O_ISREP + state)) {
        rep3 = rep2; rep2 = rep1; rep1 = rep0;
        len = this.len(O_LEN, posState);
        state = state < 7 ? 7 : 10;
        var slot = this.tree(O_POSSLOT + ((len > 3 ? 3 : len) << 6), 6);
        var dist;
        if (slot < 4) {
          dist = slot;
        } else {
          var nd = (slot >> 1) - 1;
          dist = (2 | (slot & 1)) * Math.pow(2, nd);
          if (slot < 14) {
            dist += this.revTree(O_POSDEC + dist - slot, nd);
          } else {
            dist += this.direct(nd - 4) * 16;
            dist += this.revTree(O_ALIGN, 4);
          }
        }
        rep0 = dist;
        if (rep0 === 0xffffffff) throw fail('LZMA stream ended early.');
      } else {
        if (processed === 0) throw fail(corrupt);
        if (!this.bit(O_ISREPG0 + state)) {
          if (!this.bit(O_ISREP0LONG + st16)) {
            state = state < 7 ? 9 : 11;
            if (rep0 >= processed) throw fail(corrupt);
            out[outPos] = out[outPos - rep0 - 1];
            outPos++;
            continue;
          }
        } else {
          var d;
          if (!this.bit(O_ISREPG1 + state)) {
            d = rep1;
          } else {
            if (!this.bit(O_ISREPG2 + state)) d = rep2;
            else { d = rep3; rep3 = rep2; }
            rep2 = rep1;
          }
          rep1 = rep0; rep0 = d;
        }
        len = this.len(O_REPLEN, posState);
        state = state < 7 ? 8 : 11;
      }

      len += 2;
      if (rep0 >= processed) throw fail(corrupt);
      if (outPos + len > outEnd) throw fail(corrupt);
      var src = outPos - rep0 - 1;
      if (rep0 + 1 >= len) {
        out.copyWithin(outPos, src, src + len);
        outPos += len;
      } else {
        for (var k = 0; k < len; k++) out[outPos++] = out[src++];
      }
    }
    this.state = state; this.rep0 = rep0; this.rep1 = rep1; this.rep2 = rep2; this.rep3 = rep3;
    if (this.pos > this.buf.length) throw fail('LZMA data is truncated.');
  };

  function splitProps(d) {
    if (d >= 225) throw fail('LZMA properties are invalid.');
    var lc = d % 9;
    d = (d / 9) | 0;
    return { lc: lc, lp: d % 5, pb: (d / 5) | 0 };
  }

  function lzmaDecode(props, input, outSize) {
    var p = splitProps(props[0]);
    var dec = new Lzma();
    dec.setProps(p.lc, p.lp, p.pb);
    dec.resetState();
    dec.initRc(input, 0);
    var out = new Uint8Array(outSize);
    dec.decodeRun(out, 0, outSize, 0);
    return out;
  }

  function lzma2Decode(input, sizeHint, startPos) {
    var start = startPos || 0;
    var p = start;
    var out = new Out(sizeHint || input.length * 3);
    var dec = new Lzma();
    var dictStart = 0;
    for (;;) {
      if (p >= input.length) throw fail('LZMA2 data is truncated.');
      var c = input[p++];
      if (c === 0) break;
      if (c === 1 || c === 2) {
        if (p + 2 > input.length) throw fail('LZMA2 data is truncated.');
        var n = ((input[p] << 8) | input[p + 1]) + 1;
        p += 2;
        if (p + n > input.length) throw fail('LZMA2 data is truncated.');
        if (c === 1) dictStart = out.len;
        out.ensure(n);
        out.buf.set(input.subarray(p, p + n), out.len);
        out.len += n;
        p += n;
        continue;
      }
      if (c < 0x80) throw fail('LZMA2 data is corrupt.');
      if (p + 4 > input.length) throw fail('LZMA2 data is truncated.');
      var usize = (((c & 0x1f) << 16) | (input[p] << 8) | input[p + 1]) + 1;
      var csize = ((input[p + 2] << 8) | input[p + 3]) + 1;
      p += 4;
      var mode = (c >> 5) & 3;
      if (mode === 3) dictStart = out.len;
      if (mode >= 2) {
        var pr = splitProps(input[p++]);
        if (pr.lc + pr.lp > 4) throw fail('LZMA2 properties are invalid.');
        dec.setProps(pr.lc, pr.lp, pr.pb);
      } else if (!dec.probs) {
        throw fail('LZMA2 data is corrupt.');
      }
      if (mode >= 1) dec.resetState();
      if (p + csize > input.length) throw fail('LZMA2 data is truncated.');
      out.ensure(usize);
      dec.initRc(input, p);
      dec.decodeRun(out.buf, out.len, out.len + usize, dictStart);
      if (dec.pos > p + csize) throw fail('LZMA2 data is corrupt.');
      out.len += usize;
      p += csize;
    }
    return { data: out.result(), consumed: p - start };
  }

  /* ---------- BZip2 ---------- */
  function bunzip2(data) {
    var bitBuf = 0, bitCnt = 0, pos = 0;

    function bits(n) {
      while (bitCnt < n) {
        if (pos >= data.length) throw fail('BZip2 data is truncated.');
        bitBuf = (bitBuf << 8) | data[pos++];
        bitCnt += 8;
      }
      var v = (bitBuf >>> (bitCnt - n)) & ((1 << n) - 1);
      bitCnt -= n;
      bitBuf &= (1 << bitCnt) - 1;
      return v;
    }

    var out = new Out(data.length * 4);
    var streams = 0;

    while (pos < data.length) {
      bitBuf = 0; bitCnt = 0;
      if (streams > 0) {
        while (pos < data.length && data[pos] === 0) pos++;   // padding between streams
        if (pos >= data.length) break;
      }
      if (bits(8) !== 0x42 || bits(8) !== 0x5a || bits(8) !== 0x68) {
        if (streams > 0) break;
        throw fail('This is not a valid BZip2 file.');
      }
      var level = bits(8) - 0x30;
      if (level < 1 || level > 9) throw fail('This is not a valid BZip2 file.');
      var blockMax = level * 100000;
      var tt = new Uint32Array(blockMax);
      streams++;

      for (;;) {
        var m1 = bits(24), m2 = bits(24);
        if (m1 === 0x177245 && m2 === 0x385090) { bits(16); bits(16); break; }
        if (m1 !== 0x314159 || m2 !== 0x265359) throw fail('BZip2 data is corrupt.');
        bits(16); bits(16);                       // block CRC (not verified)
        if (bits(1)) throw fail('Randomised BZip2 blocks are not supported.');
        var origPtr = bits(24);

        var seqToUnseq = [];
        var used16 = bits(16);
        for (var i = 0; i < 16; i++) {
          if (used16 & (0x8000 >> i)) {
            var mm = bits(16);
            for (var j = 0; j < 16; j++) if (mm & (0x8000 >> j)) seqToUnseq.push(i * 16 + j);
          }
        }
        var nInUse = seqToUnseq.length;
        if (!nInUse) throw fail('BZip2 data is corrupt.');
        var alphaSize = nInUse + 2;
        var nGroups = bits(3);
        if (nGroups < 2 || nGroups > 6) throw fail('BZip2 data is corrupt.');
        var nSelectors = bits(15);
        if (nSelectors < 1) throw fail('BZip2 data is corrupt.');

        var pp = [];
        for (i = 0; i < nGroups; i++) pp.push(i);
        var selectors = new Uint8Array(nSelectors);
        for (i = 0; i < nSelectors; i++) {
          var jj = 0;
          while (bits(1)) { jj++; if (jj >= nGroups) throw fail('BZip2 data is corrupt.'); }
          var tmp = pp[jj];
          for (; jj > 0; jj--) pp[jj] = pp[jj - 1];
          pp[0] = tmp;
          selectors[i] = tmp;
        }

        var limit = [], base = [], perm = [], minLens = [];
        for (var t = 0; t < nGroups; t++) {
          var lens = new Uint8Array(alphaSize);
          var curr = bits(5);
          for (i = 0; i < alphaSize; i++) {
            for (;;) {
              if (curr < 1 || curr > 20) throw fail('BZip2 data is corrupt.');
              if (!bits(1)) break;
              if (!bits(1)) curr++; else curr--;
            }
            lens[i] = curr;
          }
          var minLen = 32, maxLen = 0;
          for (i = 0; i < alphaSize; i++) {
            if (lens[i] > maxLen) maxLen = lens[i];
            if (lens[i] < minLen) minLen = lens[i];
          }
          var tPerm = new Int32Array(alphaSize), tBase = new Int32Array(23), tLimit = new Int32Array(23);
          var np = 0;
          for (i = minLen; i <= maxLen; i++) for (j = 0; j < alphaSize; j++) if (lens[j] === i) tPerm[np++] = j;
          for (i = 0; i < alphaSize; i++) tBase[lens[i] + 1]++;
          for (i = 1; i < 23; i++) tBase[i] += tBase[i - 1];
          var vec = 0;
          for (i = minLen; i <= maxLen; i++) {
            vec += tBase[i + 1] - tBase[i];
            tLimit[i] = vec - 1;
            vec <<= 1;
          }
          for (i = minLen + 1; i <= maxLen; i++) tBase[i] = ((tLimit[i - 1] + 1) << 1) - tBase[i];
          limit.push(tLimit); base.push(tBase); perm.push(tPerm); minLens.push(minLen);
        }

        // Huffman + MTF + RLE2 decode
        var EOB = nInUse + 1;
        var yy = new Uint8Array(nInUse);
        for (i = 0; i < nInUse; i++) yy[i] = i;
        var unzftab = new Int32Array(256);
        var nblock = 0, groupNo = -1, groupPos = 0, g = 0;

        var nextSym = function () {
          if (groupPos === 0) {
            groupNo++;
            if (groupNo >= nSelectors) throw fail('BZip2 data is corrupt.');
            groupPos = 50;
            g = selectors[groupNo];
          }
          groupPos--;
          var zn = minLens[g];
          var zvec = bits(zn);
          var lim = limit[g];
          while (zvec > lim[zn]) {
            zn++;
            if (zn > 20) throw fail('BZip2 data is corrupt.');
            zvec = (zvec << 1) | bits(1);
          }
          var idx = zvec - base[g][zn];
          if (idx < 0 || idx >= alphaSize) throw fail('BZip2 data is corrupt.');
          return perm[g][idx];
        };

        var sym = nextSym();
        for (;;) {
          if (sym === EOB) break;
          if (sym <= 1) {
            var es = 0, N = 1;
            do {
              es += sym === 0 ? N : N * 2;
              N *= 2;
              if (N > 4194304) throw fail('BZip2 data is corrupt.');
              sym = nextSym();
            } while (sym <= 1);
            var uc = seqToUnseq[yy[0]];
            if (nblock + es > blockMax) throw fail('BZip2 data is corrupt.');
            unzftab[uc] += es;
            while (es-- > 0) tt[nblock++] = uc;
            continue;
          }
          if (nblock >= blockMax) throw fail('BZip2 data is corrupt.');
          var nn = sym - 1;
          var v = yy[nn];
          for (; nn > 0; nn--) yy[nn] = yy[nn - 1];
          yy[0] = v;
          uc = seqToUnseq[v];
          unzftab[uc]++;
          tt[nblock++] = uc;
          sym = nextSym();
        }

        if (origPtr >= nblock && nblock > 0) throw fail('BZip2 data is corrupt.');
        if (nblock === 0) continue;

        // inverse BWT
        var cftab = new Int32Array(257);
        for (i = 0; i < 256; i++) cftab[i + 1] = cftab[i] + unzftab[i];
        for (i = 0; i < nblock; i++) {
          var b8 = tt[i] & 0xff;
          tt[cftab[b8]++] |= i << 8;
        }
        var tPos = tt[origPtr] >>> 8;

        // un-BWT + RLE1 decode
        var run = 0, prevCh = -1;
        out.ensure(nblock + 16);
        for (i = 0; i < nblock; i++) {
          tPos = tt[tPos];
          var ch = tPos & 0xff;
          tPos >>>= 8;
          if (run === 4) {
            out.ensure(ch + nblock - i + 16);
            for (var r = 0; r < ch; r++) out.buf[out.len++] = prevCh;
            run = 0; prevCh = -1;
          } else {
            if (out.len >= out.buf.length) out.ensure(nblock - i + 16);
            out.buf[out.len++] = ch;
            if (ch === prevCh) run++; else { run = 1; prevCh = ch; }
          }
        }
      }
    }
    if (!streams) throw fail('This is not a valid BZip2 file.');
    return out.result();
  }

  /* ---------- BCJ / Delta filters (decode direction, in place) ---------- */
  function bcjX86(buf, startPos) {
    var size = buf.length;
    if (size <= 4) return buf;
    var maskAllowed = [true, true, true, false, true, false, false, false];
    var maskBit = [0, 1, 2, 2, 3, 3, 3, 3];
    var pos0 = startPos || 0;
    var prevPos = -1, prevMask = 0;
    var limit = size - 4;
    function msb(b) { return b === 0 || b === 0xff; }
    for (var i = 0; i < limit; i++) {
      if ((buf[i] & 0xfe) !== 0xe8) continue;
      var d = i - prevPos;
      if (d > 3) {
        prevMask = 0;
      } else {
        prevMask = (prevMask << (d - 1)) & 7;
        if (prevMask !== 0) {
          var bb = buf[i + 4 - maskBit[prevMask]];
          if (!maskAllowed[prevMask] || msb(bb)) {
            prevPos = i;
            prevMask = (prevMask << 1) | 1;
            continue;
          }
        }
      }
      prevPos = i;
      if (msb(buf[i + 4])) {
        var src = (buf[i + 1] | (buf[i + 2] << 8) | (buf[i + 3] << 16) | (buf[i + 4] << 24)) >>> 0;
        var dest;
        for (;;) {
          dest = (src - (pos0 + i + 5)) >>> 0;
          if (prevMask === 0) break;
          var j = maskBit[prevMask] * 8;
          var b2 = (dest >>> (24 - j)) & 0xff;
          if (!msb(b2)) break;
          src = (dest ^ ((1 << (32 - j)) - 1)) >>> 0;
        }
        dest &= 0x01ffffff;
        if (dest & 0x01000000) dest |= 0xfe000000;
        buf[i + 1] = dest & 0xff;
        buf[i + 2] = (dest >>> 8) & 0xff;
        buf[i + 3] = (dest >>> 16) & 0xff;
        buf[i + 4] = (dest >>> 24) & 0xff;
        i += 4;
      } else {
        prevMask = (prevMask << 1) | 1;
      }
    }
    return buf;
  }

  function bcjArm(buf, startPos) {
    var pos0 = startPos || 0;
    for (var i = 0; i + 4 <= buf.length; i += 4) {
      if (buf[i + 3] !== 0xeb) continue;
      var src = (buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16)) << 2;
      var dest = ((src - (pos0 + i + 8)) >>> 2) & 0xffffff;
      buf[i] = dest & 0xff; buf[i + 1] = (dest >>> 8) & 0xff; buf[i + 2] = (dest >>> 16) & 0xff;
    }
    return buf;
  }

  function bcjArmT(buf, startPos) {
    var pos0 = startPos || 0;
    for (var i = 0; i + 4 <= buf.length; i += 2) {
      if ((buf[i + 1] & 0xf8) !== 0xf0 || (buf[i + 3] & 0xf8) !== 0xf8) continue;
      var src = (((buf[i + 1] & 7) << 19) | (buf[i] << 11) | ((buf[i + 3] & 7) << 8) | buf[i + 2]) << 1;
      var dest = (src - (pos0 + i + 4)) >>> 1;
      buf[i + 1] = 0xf0 | ((dest >>> 19) & 7);
      buf[i] = (dest >>> 11) & 0xff;
      buf[i + 3] = 0xf8 | ((dest >>> 8) & 7);
      buf[i + 2] = dest & 0xff;
      i += 2;
    }
    return buf;
  }

  function bcjPpc(buf, startPos) {
    var pos0 = startPos || 0;
    for (var i = 0; i + 4 <= buf.length; i += 4) {
      if ((buf[i] >> 2) !== 0x12 || (buf[i + 3] & 3) !== 1) continue;
      var src = (((buf[i] & 3) << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | (buf[i + 3] & ~3)) >>> 0;
      var dest = (src - (pos0 + i)) >>> 0;
      buf[i] = 0x48 | ((dest >>> 24) & 3);
      buf[i + 1] = (dest >>> 16) & 0xff;
      buf[i + 2] = (dest >>> 8) & 0xff;
      buf[i + 3] = (buf[i + 3] & 3) | (dest & 0xfc);
    }
    return buf;
  }

  function bcjSparc(buf, startPos) {
    var pos0 = startPos || 0;
    for (var i = 0; i + 4 <= buf.length; i += 4) {
      if (!((buf[i] === 0x40 && (buf[i + 1] & 0xc0) === 0x00) ||
            (buf[i] === 0x7f && (buf[i + 1] & 0xc0) === 0xc0))) continue;
      var src = ((buf[i] << 24) | (buf[i + 1] << 16) | (buf[i + 2] << 8) | buf[i + 3]) >>> 0;
      src = (src << 2) >>> 0;
      var dest = ((src - (pos0 + i)) >>> 0) >>> 2;
      dest = ((((0 - ((dest >>> 22) & 1)) << 22) & 0x3fffffff) | (dest & 0x3fffff) | 0x40000000) >>> 0;
      buf[i] = (dest >>> 24) & 0xff; buf[i + 1] = (dest >>> 16) & 0xff;
      buf[i + 2] = (dest >>> 8) & 0xff; buf[i + 3] = dest & 0xff;
    }
    return buf;
  }

  function delta(buf, distance) {
    var d = distance || 1;
    for (var i = d; i < buf.length; i++) buf[i] = (buf[i] + buf[i - d]) & 0xff;
    return buf;
  }

  /* ---------- DecompressionStream helpers ---------- */
  function viaStream(bytes, format) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(fail('This browser cannot decompress data (Chrome 103 or newer is required).'));
    }
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
    return new Response(stream).arrayBuffer().then(function (ab) { return new Uint8Array(ab); }, function () {
      throw fail('The compressed data is damaged or truncated.');
    });
  }
  function inflateRaw(bytes) { return viaStream(bytes, 'deflate-raw'); }
  function gunzip(bytes) { return viaStream(bytes, 'gzip'); }

  var api = {
    Out: Out, fail: fail, crc32: crc32,
    lzmaDecode: lzmaDecode, lzma2Decode: lzma2Decode, bunzip2: bunzip2,
    bcjX86: bcjX86, bcjArm: bcjArm, bcjArmT: bcjArmT, bcjPpc: bcjPpc, bcjSparc: bcjSparc, delta: delta,
    inflateRaw: inflateRaw, gunzip: gunzip
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PATHIFY_CODECS = api;
})(typeof self !== 'undefined' ? self : globalThis);
