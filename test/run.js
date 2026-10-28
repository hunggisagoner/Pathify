// Run: python3 make_fixtures.py && node run.js
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const P = path.join(__dirname, '..') + '/';
const A = require(P + 'archive.js');
const L = require(P + 'lib.js');

const srcRoot = path.join(__dirname, '.tmp', 'src');
function walk(d, base = '') {
  let out = {};
  for (const n of fs.readdirSync(path.join(d, base))) {
    const rel = base ? base + '/' + n : n;
    const st = fs.statSync(path.join(d, rel));
    if (st.isDirectory()) Object.assign(out, walk(d, rel)); else out[rel] = fs.readFileSync(path.join(d, rel));
  }
  return out;
}
const truth = walk(srcRoot);
const h = b => crypto.createHash('sha1').update(b).digest('hex');

async function extractAll(file) {
  const buf = fs.readFileSync(file);
  const blob = new Blob([buf]);
  const t0 = Date.now();
  const ar = await A.open(blob, path.basename(file));
  const got = {};
  for (const e of ar.entries) {
    if (e.isDir || e.symlink) continue;
    const n = L.normPath(e.name);
    if (n.error || !n.value) continue;
    got[n.value] = Buffer.from(await ar.read(e));
  }
  return { got, ms: Date.now() - t0, fmt: ar.format, count: ar.entries.length };
}

function compare(got, expect) {
  const bad = [];
  for (const k of Object.keys(expect)) {
    if (!got[k]) bad.push('missing ' + k);
    else if (!got[k].equals(expect[k])) bad.push('differs ' + k + ' (' + got[k].length + ' vs ' + expect[k].length + ')');
  }
  for (const k of Object.keys(got)) if (!expect[k]) bad.push('extra ' + k);
  return bad;
}

(async () => {
  let fails = 0;
  const dir = path.join(__dirname, '.tmp', 'fx');
  const singles = {
    'single.txt.gz': 'single.txt', 'single.txt.bz2': 'single.txt', 'single.txt.xz': 'single.txt',
    'lvl1.txt.bz2': 'lvl1.txt', 'multiblock.bin.xz': 'multiblock.bin', 'crc64.bin.xz': 'crc64.bin',
    'bcj.exe.xz': 'bcj.exe', 'delta.bin.xz': 'delta.bin', 'arm.bin.xz': 'arm.bin'
  };
  const singleSrc = {
    'single.txt': 'big/big.txt', 'lvl1.txt': 'big/big.txt', 'multiblock.bin': 'data/runs.bin',
    'crc64.bin': 'data/random.bin', 'bcj.exe': 'bin/fake.exe', 'delta.bin': 'data/ints.bin', 'arm.bin': 'bin/fake.arm'
  };
  for (const f of fs.readdirSync(dir).sort()) {
    let expect = truth, label = f;
    try {
      const r = await extractAll(path.join(dir, f));
      if (singles[f]) {
        const name = singles[f];
        expect = { [name]: truth[singleSrc[name]] };
      } else if (f === 'multi.bz2') {
        // concatenated bzip2 streams -> one plain file (README + main)
        const exp = Buffer.concat([truth['README.md'], truth['src/main.js']]);
        const vals = Object.values(r.got);
        const ok = vals.length === 1 && vals[0].equals(exp);
        console.log((ok ? 'PASS ' : 'FAIL ') + f.padEnd(40) + r.ms + 'ms');
        if (!ok) fails++;
        continue;
      }
      const bad = compare(r.got, expect);
      if (bad.length) { fails++; console.log('FAIL ' + f.padEnd(40), bad.slice(0, 4).join('; ')); }
      else console.log('PASS ' + f.padEnd(40) + String(r.ms).padStart(6) + 'ms  ' + r.fmt + ' (' + Object.keys(r.got).length + ' files)');
    } catch (e) {
      fails++;
      console.log('FAIL ' + f.padEnd(40), e.stack.split('\n').slice(0, 3).join(' | '));
    }
  }
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})();
