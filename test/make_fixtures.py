# Builds test archives into test/.tmp (about 100 MB; delete the folder when done).
import os, random, struct, shutil, subprocess, zipfile, sys
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from mk7z import write7z
os.makedirs(os.path.join(HERE, '.tmp'), exist_ok=True)
os.chdir(os.path.join(HERE, '.tmp'))

random.seed(7)
root = 'src'
shutil.rmtree(root, ignore_errors=True)
files = {}

def put(path, data):
    files[path] = data
    full = os.path.join(root, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    open(full, 'wb').write(data)

words = "the quick brown fox jumps over lazy dog pathify github upload folder archive lzma range decoder".split()
def text(n):
    return (' '.join(random.choice(words) for _ in range(n))).encode()

put('README.md', text(3000))
put('src/main.js', b'console.log("hi");\n' * 500)
put('src/deep/er/est/file.txt', text(20000))
put('data/random.bin', bytes(random.getrandbits(8) for _ in range(300000)))
put('data/zeros.bin', b'\x00' * 700000)
put('data/runs.bin', b''.join(bytes([random.randrange(256)]) * random.randrange(1, 400) for _ in range(3000)))
put('empty.txt', b'')
put('unicode/tệp tiếng việt.txt', 'Xin chào thế giới\n'.encode() * 50)
put('.gitignore', b'node_modules\n')
# x86-like data with E8 calls
x = bytearray()
for i in range(40000):
    x += b'\xe8' + struct.pack('<i', random.randrange(-5000, 5000)) + bytes([random.randrange(256) for _ in range(random.randrange(0, 6))])
put('bin/fake.exe', bytes(x))
# arm-like data
a = bytearray()
for i in range(30000):
    a += struct.pack('<I', 0xEB000000 | random.randrange(0, 0xFFFFFF)) if random.random() < 0.5 else struct.pack('<I', random.getrandbits(32))
put('bin/fake.arm', bytes(a))
# int32 series for delta
put('data/ints.bin', b''.join(struct.pack('<I', i * 3 + random.randrange(4)) for i in range(60000)))
# bigger text to force LZMA2 multi-chunk (> 2MB uncompressed chunks)
put('big/big.txt', text(900000))

import json
json.dump({k: len(v) for k, v in files.items()}, open('manifest.json', 'w'))
os.makedirs('fx', exist_ok=True)
def sh(c): subprocess.check_call(c, shell=True)
sh('rm -rf fx/*')
sh('tar -C src -cf fx/a.tar .')
sh('tar -C src -czf fx/a.tar.gz .')
sh('tar -C src -cjf fx/a.tar.bz2 .')
sh('tar -C src -cJf fx/a.tar.xz .')
sh('tar -C src --format=posix -cf fx/pax.tar .')
sh('tar -C src --format=gnu -cf fx/gnu.tar .')
sh('cp src/big/big.txt fx/single.txt && gzip -k -9 fx/single.txt && bzip2 -k -9 fx/single.txt && xz -k -9 fx/single.txt')
sh('rm fx/single.txt')
sh('xz -T2 --block-size=200000 -k -c src/data/runs.bin > fx/multiblock.bin.xz')
sh('xz --check=crc64 -k -c src/data/random.bin > fx/crc64.bin.xz')
sh('xz --x86 --lzma2=preset=6 -k -c src/bin/fake.exe > fx/bcj.exe.xz')
sh('xz --delta=dist=4 --lzma2=preset=6 -k -c src/data/ints.bin > fx/delta.bin.xz')
sh('xz --arm --lzma2=preset=6 -k -c src/bin/fake.arm > fx/arm.bin.xz')
# many bzip2 streams and level 1
sh('bzip2 -1 -k -c src/big/big.txt > fx/lvl1.txt.bz2')
sh('(bzip2 -c src/README.md; bzip2 -c src/main.js 2>/dev/null || bzip2 -c src/src/main.js) > fx/multi.bz2')
with zipfile.ZipFile('fx/a.zip', 'w', zipfile.ZIP_DEFLATED) as z:
    for k, v in files.items(): z.writestr(k, v)

# 7z variants
fl = [(k, v, 0o644) for k, v in files.items()] + [('emptydir', None, 0o755)]
for method in ['copy', 'lzma', 'lzma_lc0lp2pb0', 'lzma2', 'bzip2', 'deflate', 'bcj+lzma2', 'bcj+lzma', 'arm+lzma2', 'delta+lzma2']:
    for solid in (True, False):
        for enc in (False, True):
            write7z(f'fx/{method}.{"solid" if solid else "nosolid"}.{"enc" if enc else "raw"}.7z', fl, method, solid, enc)
print('done', len(os.listdir('fx')))
