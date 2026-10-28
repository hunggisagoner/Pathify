import lzma, struct, zlib, bz2, os, sys

def wnum(v):
    if v < 0x80: return bytes([v])
    for i in range(1, 9):
        if v < (1 << (7 * (i + 1))):
            first = ((0xFF00 >> i) & 0xFF) | (v >> (8 * i))
            return bytes([first]) + (v & ((1 << (8 * i)) - 1)).to_bytes(i, 'little')
    return b'\xFF' + v.to_bytes(8, 'little')

def crc(b): return zlib.crc32(b) & 0xFFFFFFFF
def u32(v): return struct.pack('<I', v)
def u64(v): return struct.pack('<Q', v)

def lzma1_props(lc=3, lp=0, pb=2, d=1 << 20):
    return bytes([(pb * 5 + lp) * 9 + lc]) + u32(d)

def compress(method, data):
    """returns (coders, bind, packed_index, packed_bytes, out_sizes)
    coders: list of (id_bytes, props or None)."""
    n = len(data)
    if method == 'copy':
        return [(b'\x00', None)], [], 0, data, [n]
    if method == 'lzma':
        raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': lzma.FILTER_LZMA1, 'dict_size': 1 << 20, 'lc': 3, 'lp': 0, 'pb': 2, 'preset': 6}])
        return [(b'\x03\x01\x01', lzma1_props())], [], 0, raw, [n]
    if method == 'lzma_lc0lp2pb0':
        raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': lzma.FILTER_LZMA1, 'dict_size': 1 << 16, 'lc': 0, 'lp': 2, 'pb': 0, 'preset': 6}])
        return [(b'\x03\x01\x01', lzma1_props(0, 2, 0, 1 << 16))], [], 0, raw, [n]
    if method == 'lzma2':
        raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': lzma.FILTER_LZMA2, 'dict_size': 1 << 20, 'preset': 9}])
        return [(b'\x21', b'\x14')], [], 0, raw, [n]
    if method == 'bzip2':
        return [(b'\x04\x02\x02', None)], [], 0, bz2.compress(data), [n]
    if method == 'deflate':
        c = zlib.compressobj(9, zlib.DEFLATED, -15)
        return [(b'\x04\x01\x08', None)], [], 0, c.compress(data) + c.flush(), [n]
    filt = {'bcj': (lzma.FILTER_X86, b'\x04', None), 'arm': (lzma.FILTER_ARM, b'\x07', None),
            'armt': (lzma.FILTER_ARMTHUMB, b'\x08', None), 'ppc': (lzma.FILTER_POWERPC, b'\x05', None),
            'sparc': (lzma.FILTER_SPARC, b'\x09', None)}
    for k, (fid, bid, _) in filt.items():
        if method == k + '+lzma2':
            raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': fid}, {'id': lzma.FILTER_LZMA2, 'preset': 6}])
            return [(bid, None), (b'\x21', b'\x14')], [(0, 1)], 1, raw, [n, n]
        if method == k + '+lzma':
            raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': fid}, {'id': lzma.FILTER_LZMA1, 'dict_size': 1 << 20, 'lc': 3, 'lp': 0, 'pb': 2}])
            return [(bid, None), (b'\x03\x01\x01', lzma1_props())], [(0, 1)], 1, raw, [n, n]
    if method == 'delta+lzma2':
        raw = lzma.compress(data, format=lzma.FORMAT_RAW, filters=[{'id': lzma.FILTER_DELTA, 'dist': 4}, {'id': lzma.FILTER_LZMA2, 'preset': 6}])
        return [(b'\x03', b'\x03'), (b'\x21', b'\x14')], [(0, 1)], 1, raw, [n, n]
    raise ValueError(method)

def folder_bytes(coders, bind, packed_idx, out_sizes):
    b = wnum(len(coders))
    for cid, props in coders:
        flag = len(cid) | (0x20 if props else 0)
        b += bytes([flag]) + cid
        if props: b += wnum(len(props)) + props
    for i, o in bind: b += wnum(i) + wnum(o)
    n_in = len(coders)
    if n_in - len(bind) > 1:
        raise NotImplementedError
    return b

def streams_info(pack_pos, folders, subs, with_sub=True):
    """folders: list of dict(coders,bind,packed_idx,packed,out_sizes,crc)
       subs: list per folder of list of (size, crc)"""
    b = b'\x06' + wnum(pack_pos) + wnum(len(folders)) + b'\x09'
    for f in folders: b += wnum(len(f['packed'][0]))
    b += b'\x00'
    b += b'\x07\x0b' + wnum(len(folders)) + b'\x00'
    for f in folders: b += folder_bytes(f['coders'], f['bind'], f['packed_idx'], f['out_sizes'])
    b += b'\x0c'
    for f in folders:
        for s in f['out_sizes']: b += wnum(s)
    if with_sub is False:
        b += b'\x0a\x01' + b''.join(u32(f['crc']) for f in folders)
    b += b'\x00'
    if with_sub:
        b += b'\x08\x0d'
        for s in subs: b += wnum(len(s))
        b += b'\x09'
        for s in subs:
            for size, c in s[:-1]: b += wnum(size)
        # digests for all substreams (folder crc not set)
        allc = [c for s in subs for (_, c) in s]
        b += b'\x0a\x01' + b''.join(u32(c) for c in allc)
        b += b'\x00'
    b += b'\x00'
    return b

def write7z(path, files, method='lzma2', solid=True, encode_header=False, header_method='lzma'):
    """files: list of (name, bytes or None for dir, mode)"""
    data_files = [(n, d, m) for (n, d, m) in files if d is not None and len(d) > 0]
    empty_files = [(n, d, m) for (n, d, m) in files if d is not None and len(d) == 0]
    dirs = [(n, d, m) for (n, d, m) in files if d is None]
    ordered = data_files + empty_files + dirs
    packed_blob = b''
    folders = []; subs = []
    groups = [data_files] if solid and data_files else [[f] for f in data_files]
    for g in groups:
        blob = b''.join(d for (_, d, _) in g)
        coders, bind, pidx, packed, osz = compress(method, blob)
        folders.append(dict(coders=coders, bind=bind, packed_idx=pidx, packed=[packed], out_sizes=osz, crc=crc(blob)))
        subs.append([(len(d), crc(d)) for (_, d, _) in g])
        packed_blob += packed

    h = b'\x01'
    if folders:
        h += b'\x04' + streams_info(0, folders, subs)
    h += b'\x05' + wnum(len(ordered))
    # empty stream
    n_empty = len(empty_files) + len(dirs)
    if n_empty:
        bits = [0] * len(data_files) + [1] * n_empty
        h += prop(0x0e, bitvec(bits))
        ef = [1] * len(empty_files) + [0] * len(dirs)
        h += prop(0x0f, bitvec(ef))
    names = b''.join(n.encode('utf-16le') + b'\x00\x00' for (n, _, _) in ordered)
    h += prop(0x11, b'\x00' + names)
    attrs = b''
    for (n, d, m) in ordered:
        a = 0x20 if d is not None else 0x10
        a |= 0x8000 | (m << 16)
        attrs += u32(a)
    h += prop(0x15, b'\x01\x00' + attrs)
    h += b'\x00'   # end FilesInfo
    h += b'\x00'   # end Header

    body = packed_blob
    if encode_header:
        coders, bind, pidx, packed, osz = compress(header_method, h)
        hf = dict(coders=coders, bind=bind, packed_idx=pidx, packed=[packed], out_sizes=osz, crc=crc(h))
        enc = b'\x17' + (b'\x06' + wnum(len(body)) + wnum(1) + b'\x09' + wnum(len(packed)) + b'\x00'
              + b'\x07\x0b' + wnum(1) + b'\x00' + folder_bytes(coders, bind, pidx, osz) + b'\x0c'
              + b''.join(wnum(s) for s in osz) + b'\x0a\x01' + u32(crc(h)) + b'\x00' + b'\x00')
        body += packed
        h = enc
    nh_off = len(body)
    out = b'7z\xbc\xaf\x27\x1c\x00\x04'
    start = u64(nh_off) + u64(len(h)) + u32(crc(h))
    out += u32(crc(start)) + start + body + h
    open(path, 'wb').write(out)

def prop(t, payload): return bytes([t]) + wnum(len(payload)) + payload
def bitvec(bits):
    out = bytearray((len(bits) + 7) // 8)
    for i, b in enumerate(bits):
        if b: out[i >> 3] |= 0x80 >> (i & 7)
    return bytes(out)
