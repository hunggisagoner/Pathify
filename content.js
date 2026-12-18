/* Pathify — content script.
 *
 * On /{owner}/{repo}/upload/{branch}[/dir] the script intercepts files the
 * user drops or picks BEFORE GitHub sees them and shows an editable list with
 * ONE path box per file ("folder/sub-folder/file-name.ext"). Archives (zip, 7z,
 * tar, tar.gz, tar.bz2, tar.xz, gz, bz2, xz) get an Extract button that unpacks
 * them in the browser and merges the files into the list. "Send to GitHub" then
 * hands everything to GitHub's own <file-attachment> element, which creates
 * missing folders itself on commit.
 *
 * Why a fake folder tree: GitHub's <file-attachment> only learns a file's
 * folder from the entries returned by DataTransfer.items[i].webkitGetAsEntry()
 * (what a real folder drop provides). The synthetic drop is built by bridge.js,
 * which runs in the page's own JavaScript world: content scripts live in an
 * isolated world, so anything they attach to a DataTransfer or File would be
 * invisible to GitHub's code. This file only posts the list to the bridge.
 */
(function () {
  'use strict';

  var L = window.PATHIFY_LIB;
  var A = window.PATHIFY_ARCHIVE;
  if (!L || !A || window.__pathifyLoaded) return;
  window.__pathifyLoaded = true;

  var MAX_FILES_HINT = 100;

  /* ---------- text ---------- */
  var T = {
    title: 'Pathify',
    help: 'Help',
    folderPh: 'Put all files in folder… (e.g. docs/img)',
    applyAll: 'Apply to all',
    addFiles: 'Add files',
    pathPh: 'folder/file-name.ext',
    pathLabel: 'File path',
    remove: 'Remove this file',
    cancel: 'Cancel',
    send: function (n) { return 'Send ' + n + ' file' + (n === 1 ? '' : 's') + ' to GitHub'; },
    newFolder: 'New folder',
    existing: 'Folder exists',
    checking: 'Checking…',
    unknown: 'Unknown',
    newFolderTip: 'This folder does not exist yet. GitHub will create it when you commit.',
    existingTip: 'This folder already exists in the repository.',
    sent: function (n) { return 'Sent ' + n + ' file' + (n === 1 ? '' : 's') + ' to GitHub. Review GitHub\'s list below, then commit.'; },
    warn: function (list) { return 'GitHub\'s list does not show the expected path for: ' + list + '. Check the list before committing.'; },
    hint: 'When you are ready, send the files to GitHub with their new paths.',
    hidden: 'GitHub\'s uploader may skip paths that contain a name starting with ".".',
    tooMany: 'GitHub\'s web uploader may reject more than ' + MAX_FILES_HINT + ' files at once. Consider splitting this upload.',
    zipNote: 'Archive. Extract it to merge its files into your project, or send it as a single ' +
      'file. Files are extracted into the folder in the path above.',
    extract: 'Extract',
    extracting: 'Extracting…',
    reading: 'Reading archive…',
    progress: function (i, n) { return 'Extracting ' + i + ' of ' + n + '…'; },
    strip: 'Remove the top-level folder',
    zipEmpty: 'This archive has no files to extract.',
    bridgeDown: 'Pathify could not reach its page script. Open chrome://extensions, reload Pathify, ' +
      'then refresh this GitHub tab (Chrome 111 or newer is required).',
    extracted: function (n, name, dest, replaced, skipped) {
      var s = 'Extracted ' + n + ' file' + (n === 1 ? '' : 's') + ' from ' + name + ' into ' + (dest ? dest + '/' : 'the repository root') + '.';
      if (replaced) s += ' ' + replaced + ' file' + (replaced === 1 ? '' : 's') + ' already in the list ' + (replaced === 1 ? 'was' : 'were') + ' replaced.';
      if (skipped) s += ' Skipped ' + skipped + ' system or unsafe entr' + (skipped === 1 ? 'y' : 'ies') + '.';
      return s + ' Existing files with the same path will be overwritten when you commit.';
    },
    extractFail: function (msg) { return 'Could not extract the archive: ' + msg; },
    err: {
      dotdot: 'Do not use ".." in the path.',
      git: 'The ".git" folder is not allowed.',
      empty: 'Enter a path.',
      no_name: 'The path ends with "/". Add a file name, e.g. folder/file.txt.',
      outside: 'This path is outside the current upload location. Open the upload page at the ' +
        'repository root to place files anywhere.',
      dup: 'Another file has the same path.'
    },
    helpItems: [
      ['What is this panel?', 'GitHub\'s upload page cannot rename a file or change its folder ' +
        'after you drop it. This panel lets you fix the path first, then passes the files to ' +
        'GitHub\'s own uploader.'],
      ['File path', 'The full path the file will have in the repository, written as ' +
        'folder/sub-folder/file-name.ext. Edit it like any path. Leave out the folder to place ' +
        'the file at the repository root.'],
      ['New folder / Folder exists', 'The folder part of each path is checked against your ' +
        'repository. A new folder needs no setup: GitHub creates it when you commit.'],
      ['Archives', 'A .zip, .7z, .tar, .tar.gz (.tgz), .tar.bz2 (.tbz2), .tar.xz (.txz), .gz, .bz2 or ' +
        '.xz file shows an Extract button. Extracting unpacks it in your browser and adds its files ' +
        'to this list, inside the folder shown in the archive\'s path, ready to merge with your ' +
        'project. The top-level folder is removed by default. RAR and password-protected archives ' +
        'are not supported.'],
      ['Apply to all', 'Moves every file into the folder you type, keeping their sub-folders.'],
      ['Send to GitHub', 'Hands the files to GitHub\'s uploader with the new paths. Then check ' +
        'GitHub\'s own list and press Commit.'],
      ['Limits', 'Paths must be inside the folder where you opened the upload page (open it at ' +
        'the repository root to use any folder). ".." and ".git" are not allowed. GitHub\'s ' +
        'uploader may skip names that start with "." inside folders; a note appears when that ' +
        'applies.']
    ]
  };

  /* ---------- icons (Octicons, 16px) ---------- */
  var ICONS = {
    file: ['M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z'],
    zip: ['M2 1.75C2 .784 2.784 0 3.75 0h6.586c.464 0 .909.184 1.237.513l2.914 2.914c.329.328.513.773.513 1.237v9.586A1.75 1.75 0 0 1 13.25 16h-9.5A1.75 1.75 0 0 1 2 14.25Zm1.75-.25a.25.25 0 0 0-.25.25v12.5c0 .138.112.25.25.25h9.5a.25.25 0 0 0 .25-.25V6h-2.75A1.75 1.75 0 0 1 9 4.25V1.5Zm6.75.062V4.25c0 .138.112.25.25.25h2.688l-.011-.013-2.914-2.914-.013-.011Z',
      'M6 1.5h1.25v1.25H6Zm1.25 1.25h1.25V4H7.25ZM6 4h1.25v1.25H6Zm1.25 1.25h1.25V6.5H7.25ZM6 6.5h1.25v1.25H6Z',
      'M6 8.5h2.5A.5.5 0 0 1 9 9v2.5a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1Zm1 1v2h1v-2Z'],
    x: ['M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.749.749 0 0 1 1.275.326.749.749 0 0 1-.215.734L9.06 8l3.22 3.22a.749.749 0 0 1-.326 1.275.749.749 0 0 1-.734-.215L8 9.06l-3.22 3.22a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06Z'],
    help: ['M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.92 6.085h.001a.749.749 0 1 1-1.342-.67c.169-.339.436-.701.849-.977C6.845 4.16 7.369 4 8 4a2.756 2.756 0 0 1 1.637.525c.503.377.863.965.863 1.725 0 .448-.115.83-.329 1.15-.205.307-.47.513-.692.662-.109.072-.22.138-.313.195l-.006.004a6.24 6.24 0 0 0-.26.16.952.952 0 0 0-.276.245.75.75 0 0 1-1.248-.832c.184-.264.42-.489.692-.661.103-.067.207-.132.313-.195l.007-.004c.1-.061.182-.11.258-.161a.969.969 0 0 0 .277-.245C8.96 6.514 9 6.427 9 6.25a.612.612 0 0 0-.262-.525A1.27 1.27 0 0 0 8 5.5c-.369 0-.595.09-.74.187a1.01 1.01 0 0 0-.34.398ZM9 11a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z'],
    upload: ['M2.75 14A1.75 1.75 0 0 1 1 12.25v-2.5a.75.75 0 0 1 1.5 0v2.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25v-2.5a.75.75 0 0 1 1.5 0v2.5A1.75 1.75 0 0 1 13.25 14Z',
      'M11.78 4.72a.749.749 0 1 1-1.06 1.06L8.75 3.811V9.5a.75.75 0 0 1-1.5 0V3.811L5.28 5.78a.749.749 0 1 1-1.06-1.06l3.25-3.25a.749.749 0 0 1 1.06 0l3.25 3.25Z']
  };

  /* ---------- state ---------- */
  var state = { items: [], seq: 0, result: null, helpOpen: false };
  var panel = null;
  var els = {};
  var dirCache = new Map();
  var resultTimer = 0;

  /* ---------- helpers ---------- */
  function ctx() {
    // Branch is optional: an empty repository has no branch yet, so GitHub may open
    // /{owner}/{repo}/upload or /{owner}/{repo}/upload/{branch} for it.
    var m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/upload(?:\/([^/]+)(?:\/(.*))?)?\/?$/);
    if (!m) return null;
    var dir = '';
    try { dir = L.normPath(decodeURIComponent(m[4] || '')).value; } catch (e) { dir = L.normPath(m[4] || '').value; }
    var branch = m[3] || '';
    try { branch = decodeURIComponent(branch); } catch (e) { /* keep raw */ }
    return { owner: m[1], repo: m[2], branch: branch, dir: dir };
  }

  function h(tag, props) {
    var el = document.createElement(tag);
    props = props || {};
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (k === 'class') el.className = v;
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else if (k.indexOf('on') === 0) el.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
    });
    function add(kid) {
      if (Array.isArray(kid)) kid.forEach(add);
      else if (kid != null && kid !== false) el.append(kid);
    }
    for (var i = 2; i < arguments.length; i++) add(arguments[i]);
    return el;
  }

  function icon(name) {
    var NS = 'http://www.w3.org/2000/svg';
    var s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    s.setAttribute('width', '16');
    s.setAttribute('height', '16');
    s.setAttribute('fill', 'currentColor');
    s.setAttribute('aria-hidden', 'true');
    s.setAttribute('class', 'octicon pathify-icon');
    ICONS[name].forEach(function (d) {
      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', d);
      s.appendChild(p);
    });
    return s;
  }

  function encPath(p) {
    return p.split('/').map(encodeURIComponent).join('/');
  }

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function isArchiveFile(f) {
    return A.isArchiveName(f.name) || f.type === 'application/zip' || f.type === 'application/x-zip-compressed';
  }

  function dirOf(it) {
    return L.splitPath(L.normPath(it.path).value).dir;
  }

  function dirExists(c, dir) {
    if (!dir) return Promise.resolve(true);
    if (!c.branch) return Promise.resolve(false);   // empty repository: no folder can exist yet
    var k = c.owner + '/' + c.repo + '@' + c.branch + ':' + dir;
    if (!dirCache.has(k)) {
      var url = '/' + c.owner + '/' + c.repo + '/tree/' + encPath(c.branch) + '/' + encPath(dir);
      dirCache.set(k, fetch(url, {
        credentials: 'same-origin',
        headers: { Accept: 'text/html', 'X-Requested-With': 'XMLHttpRequest' }
      }).then(function (r) {
        return r.status === 404 ? false : (r.ok ? true : null);
      }).catch(function () { return null; }));
    }
    return dirCache.get(k);
  }

  /* ---------- collecting files ---------- */
  function walk(entry, out) {
    if (entry.isFile) {
      return new Promise(function (res, rej) { entry.file(res, rej); }).then(function (file) {
        out.push({ file: file, rel: String(entry.fullPath || file.name).replace(/^\/+/, '') });
      });
    }
    if (!entry.isDirectory) return Promise.resolve();
    var reader = entry.createReader();
    function readAll() {
      return new Promise(function (res, rej) { reader.readEntries(res, rej); }).then(function (batch) {
        if (!batch.length) return;
        return batch.reduce(function (p, child) {
          return p.then(function () { return walk(child, out); });
        }, Promise.resolve()).then(readAll);
      });
    }
    return readAll();
  }

  // The synchronous part (reading dt.items) must happen inside the drop event.
  function collectFromDrop(dt) {
    var out = [];
    var entries = [];
    var items = dt.items || [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind !== 'file') continue;
      var e = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
      if (e) entries.push(e);
      else {
        var f = items[i].getAsFile();
        if (f) out.push({ file: f, rel: f.name });
      }
    }
    if (!entries.length && !out.length) {
      Array.prototype.forEach.call(dt.files || [], function (f) { out.push({ file: f, rel: f.name }); });
    }
    return entries.reduce(function (p, e) {
      return p.then(function () { return walk(e, out); });
    }, Promise.resolve()).then(function () { return out; });
  }

  /* ---------- staging ---------- */
  function makeItem(file, path) {
    return {
      id: ++state.seq, file: file, path: path, zip: isArchiveFile(file), strip: true,
      busy: false, removed: false, exists: null, timer: 0, error: null, els: {}
    };
  }

  function stage(entries) {
    var c = ctx();
    if (!c || !entries.length) return;
    state.result = null;
    var fresh = [];
    entries.forEach(function (en) {
      var n = L.normPath(L.joinPath(c.dir, en.rel));
      var it = makeItem(en.file, n.error ? L.joinPath(c.dir, en.file.name) : n.value);
      state.items.push(it);
      fresh.push(it);
    });
    render();
    fresh.forEach(check);
    if (panel && panel.scrollIntoView) panel.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  function check(it) {
    clearTimeout(it.timer);
    var n = L.normPath(it.path);
    var dir = n.error ? '' : L.splitPath(n.value).dir;
    if (n.error || !dir) { it.exists = null; paintBadge(it); return; }
    it.exists = 'checking';
    paintBadge(it);
    it.timer = setTimeout(function () {
      var c = ctx();
      if (!c) return;
      dirExists(c, dir).then(function (ex) {
        if (state.items.indexOf(it) < 0 || dirOf(it) !== dir) return;
        it.exists = ex;
        paintBadge(it);
      });
    }, 350);
  }

  function paintBadge(it) {
    var b = it.els.badge;
    if (!b) return;
    var kind = 'none', text = '', tip = '';
    var n = L.normPath(it.path);
    var dir = n.error ? '' : L.splitPath(n.value).dir;
    if (!dir) {
      kind = 'none';
    } else if (it.exists === 'checking') {
      kind = 'wait'; text = T.checking;
    } else if (it.exists === false) {
      kind = 'new'; text = T.newFolder; tip = T.newFolderTip;
    } else if (it.exists === true) {
      kind = 'ok'; text = T.existing; tip = T.existingTip;
    } else {
      kind = 'wait'; text = T.unknown;
    }
    var cls = {
      none: 'pathify-hidden',
      wait: 'Label Label--secondary',
      'new': 'Label Label--accent',
      ok: 'Label Label--success'
    };
    b.className = 'pathify-badge ' + cls[kind];
    b.textContent = text;
    b.title = tip;
  }

  function refreshValidation() {
    var c = ctx();
    var bad = 0, busy = 0;
    state.items.forEach(function (it) {
      var code = L.validatePath(it, c ? c.dir : '', state.items);
      it.error = code;
      if (it.els.err) it.els.err.textContent = code ? T.err[code] : '';
      if (it.els.warn) it.els.warn.textContent = !code && L.hasHiddenSegment(it.path) ? T.hidden : '';
      if (it.els.row) it.els.row.classList.toggle('pathify-invalid', !!code);
      if (it.els.path) it.els.path.setAttribute('aria-invalid', code ? 'true' : 'false');
      if (it.els.extract) {
        it.els.extract.disabled = !!code || it.busy;
        it.els.extract.textContent = it.busy ? T.extracting : T.extract;
      }
      if (code) bad++;
      if (it.busy) busy++;
    });
    if (els.send) {
      els.send.disabled = bad > 0 || busy > 0 || !state.items.length;
      els.send.textContent = T.send(state.items.length);
    }
    if (els.counter) els.counter.textContent = String(state.items.length);
    if (els.notice) {
      els.notice.textContent = state.items.length > MAX_FILES_HINT ? T.tooMany : '';
      els.notice.hidden = state.items.length <= MAX_FILES_HINT;
    }
  }

  /* ---------- rendering ---------- */
  function toggleHelp() {
    state.helpOpen = !state.helpOpen;
    if (els.helpBox) els.helpBox.hidden = !state.helpOpen;
    if (els.helpBtn) els.helpBtn.setAttribute('aria-expanded', String(state.helpOpen));
  }

  function ensurePanel() {
    if (panel) return;
    var c = ctx();
    els.list = h('div', { class: 'pathify-list' });
    els.status = h('div', { class: 'pathify-status', role: 'status' });
    els.notice = h('div', { class: 'pathify-notice' });
    els.notice.hidden = true;
    els.bulk = h('input', {
      class: 'form-control pathify-bulk', type: 'text', placeholder: T.folderPh,
      spellcheck: 'false', autocomplete: 'off', 'aria-label': T.folderPh,
      onkeydown: function (e) { if (e.key === 'Enter') { e.preventDefault(); applyAll(); } }
    });
    els.picker = h('input', { type: 'file', multiple: true, class: 'pathify-hidden' });
    els.picker.addEventListener('change', function () {
      var files = Array.prototype.slice.call(els.picker.files || []);
      els.picker.value = '';
      stage(files.map(function (f) { return { file: f, rel: f.name }; }));
    });
    els.send = h('button', { class: 'btn btn-primary', type: 'button', onclick: send }, '');
    els.meta = h('span', { class: 'pathify-meta' });
    els.counter = h('span', { class: 'Counter' }, '0');
    els.helpBtn = h('button', {
      class: 'btn-octicon pathify-help-btn', type: 'button', title: T.help, 'aria-label': T.help,
      'aria-expanded': String(state.helpOpen), 'aria-controls': 'pathify-help', onclick: toggleHelp
    }, icon('help'));
    els.helpBox = h('div', { class: 'pathify-help', id: 'pathify-help' },
      h('dl', {}, T.helpItems.map(function (it) {
        return [h('dt', {}, it[0]), h('dd', {}, it[1])];
      })));
    els.helpBox.hidden = !state.helpOpen;

    panel = h('div', { id: 'pathify-panel', class: 'pathify Box' },
      h('div', { class: 'pathify-head Box-header' },
        h('span', { class: 'pathify-head-icon' }, icon('upload')),
        h('h3', { class: 'pathify-title Box-title' }, T.title),
        els.counter,
        els.meta,
        els.helpBtn),
      els.helpBox,
      h('div', { class: 'pathify-bulkbar' },
        els.bulk,
        h('button', { class: 'btn', type: 'button', onclick: applyAll }, T.applyAll),
        h('button', { class: 'btn', type: 'button', onclick: function () { els.picker.click(); } }, T.addFiles),
        els.picker),
      els.list,
      els.status,
      els.notice,
      h('div', { class: 'pathify-foot Box-footer' },
        h('span', { class: 'pathify-hint' }, T.hint),
        h('span', { class: 'pathify-actions' },
          h('button', { class: 'btn', type: 'button', onclick: reset }, T.cancel),
          els.send)));
    els.meta.textContent = c ? (c.owner + '/' + c.repo + (c.branch ? ' @ ' + c.branch : '') + (c.dir ? ' / ' + c.dir : '')) : '';
  }

  function renderRow(it) {
    var pathIn = h('input', {
      class: 'form-control pathify-path', type: 'text', value: it.path, placeholder: T.pathPh,
      spellcheck: 'false', autocomplete: 'off', 'aria-label': T.pathLabel,
      oninput: function () { it.path = pathIn.value; check(it); refreshValidation(); }
    });
    var badge = h('span', { class: 'pathify-badge pathify-hidden' });
    var err = h('div', { class: 'pathify-err' });
    var warn = h('div', { class: 'pathify-warn' });
    var extract = null, note = null, strip = null;

    if (it.zip) {
      extract = h('button', { class: 'btn btn-sm', type: 'button', onclick: function () { extractArchive(it); } }, T.extract);
      note = h('span', { class: 'pathify-note' }, T.zipNote);
      strip = h('input', {
        type: 'checkbox', checked: it.strip,
        onchange: function (e) { it.strip = e.target.checked; }
      });
    }

    var row = h('div', { class: 'pathify-row Box-row' },
      h('div', { class: 'pathify-fields' },
        h('span', { class: 'pathify-fileicon' }, icon(it.zip ? 'zip' : 'file')),
        pathIn,
        badge,
        extract,
        h('span', { class: 'pathify-size' }, fmtSize(it.file.size)),
        h('button', {
          class: 'btn-octicon pathify-x', type: 'button', title: T.remove, 'aria-label': T.remove,
          onclick: function () { removeItem(it); }
        }, icon('x'))),
      it.zip ? h('div', { class: 'pathify-zipbar' },
        h('label', { class: 'pathify-check' }, strip, ' ', T.strip), note) : null,
      err, warn);
    it.els = { row: row, path: pathIn, badge: badge, err: err, warn: warn, extract: extract, note: note };
    paintBadge(it);
    return row;
  }

  function render() {
    if (!state.items.length && !state.result) { unmount(); return; }
    ensurePanel();
    els.list.textContent = '';
    state.items.forEach(function (it) { els.list.append(renderRow(it)); });
    els.list.hidden = !state.items.length;
    els.status.textContent = state.result ? state.result.text : '';
    els.status.className = 'pathify-status' + (state.result ? ' pathify-status-' + state.result.kind : '');
    els.status.hidden = !state.result;
    refreshValidation();
    mount();
  }

  function isShown(el) {
    return !!el && el.isConnected && el.getClientRects().length > 0;
  }

  // The panel sits right under GitHub's drop zone. On pages where that element is
  // missing, collapsed or hidden (e.g. an empty repository) the panel would be
  // invisible, so it floats at the bottom-right of the window instead.
  function mount() {
    if (!panel) return;
    var fa = document.querySelector('file-attachment');
    if (isShown(fa)) {
      panel.classList.remove('pathify-float');
      if (panel.previousElementSibling !== fa || !panel.isConnected) fa.insertAdjacentElement('afterend', panel);
    } else {
      panel.classList.add('pathify-float');
      if (!panel.isConnected || panel.parentNode !== document.body) document.body.appendChild(panel);
    }
    paintScheme();
  }

  // Tell the stylesheet whether the page is light or dark, measured from the real page
  // colours. This keeps the panel readable even where Primer's CSS variables are missing.
  function paintScheme() {
    if (!panel) return;
    var scheme = 'light';
    try {
      var bg = '';
      var nodes = [document.body, document.documentElement];
      for (var i = 0; i < nodes.length && !bg; i++) {
        var c = getComputedStyle(nodes[i]).backgroundColor;
        var m = c && c.match(/rgba?\(([^)]+)\)/);
        if (m) {
          var p = m[1].split(',').map(function (x) { return parseFloat(x); });
          if (p.length < 4 || p[3] > 0.5) bg = p;
        }
      }
      if (bg) {
        var lum = (0.2126 * bg[0] + 0.7152 * bg[1] + 0.0722 * bg[2]) / 255;
        scheme = lum < 0.5 ? 'dark' : 'light';
      } else {
        var mode = document.documentElement.getAttribute('data-color-mode');
        if (mode === 'dark' || (mode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)) scheme = 'dark';
      }
    } catch (e) { /* keep light */ }
    panel.setAttribute('data-pathify-scheme', scheme);
  }

  function unmount() {
    if (panel && panel.parentNode) panel.parentNode.removeChild(panel);
    panel = null;
    els = {};
  }

  function removeItem(it) {
    clearTimeout(it.timer);
    it.removed = true;
    state.items = state.items.filter(function (x) { return x !== it; });
    render();
  }

  // Move every file into the typed folder, keeping sub-folders below the upload location.
  function applyAll() {
    var c = ctx();
    var n = L.normPath(els.bulk.value);
    if (!c || n.error) return;
    state.items.forEach(function (it) {
      var cur = L.normPath(it.path).value;
      var rel = L.isUnder(c.dir, L.splitPath(cur).dir) ? L.relativeTo(c.dir, cur) : L.splitPath(cur).name;
      it.path = L.joinPath(n.value, rel);
      if (it.els.path) it.els.path.value = it.path;
      check(it);
    });
    refreshValidation();
  }

  function reset() {
    state.items.forEach(function (it) { clearTimeout(it.timer); it.removed = true; });
    clearTimeout(resultTimer);
    state.items = [];
    state.result = null;
    unmount();
  }

  /* ---------- archive extraction ---------- */
  function setNote(it, text) {
    if (it.els && it.els.note) it.els.note.textContent = text;
  }

  async function extractArchive(it) {
    if (it.busy) return;
    var c = ctx();
    var nz = L.normPath(it.path);
    if (!c || nz.error || !nz.value) return;
    var dest = L.splitPath(nz.value).dir;

    it.busy = true;
    setNote(it, T.reading);
    refreshValidation();
    try {
      await new Promise(function (r) { setTimeout(r, 30); });   // let the "Reading…" text paint first
      var archive = await A.open(it.file, it.file.name);
      var entries = archive.entries;
      var plan = [];
      var skipped = 0;
      entries.forEach(function (e) {
        if (e.isDir) return;
        var n = L.normPath(e.name);
        var first = n.value.split('/')[0];
        if (e.symlink || e.encrypted || n.error || !n.value || /^[a-zA-Z]:$/.test(first) || L.isJunk(n.value)) { skipped++; return; }
        plan.push({ entry: e, path: n.value });
      });
      if (!plan.length) throw new Error(T.zipEmpty);

      var root = it.strip ? L.commonRoot(plan.map(function (p) { return p.path; })) : '';
      if (root) plan.forEach(function (p) { p.path = p.path.slice(root.length + 1); });

      var made = [];
      for (var i = 0; i < plan.length; i++) {
        if (it.removed) return;
        var buf = await archive.read(plan[i].entry);
        var name = L.splitPath(plan[i].path).name;
        made.push({
          file: new File([buf], name, { lastModified: plan[i].entry.mtime }),
          path: L.joinPath(dest, plan[i].path)
        });
        if ((i + 1) % 10 === 0 || i + 1 === plan.length) setNote(it, T.progress(i + 1, plan.length));
      }
      if (it.removed) return;

      // Merge: the zip row is replaced by its files; same-path files already in the list are replaced.
      var taken = {};
      made.forEach(function (m) { taken[m.path.toLowerCase()] = true; });
      var at = state.items.indexOf(it);
      var replaced = 0;
      var kept = [];
      state.items.forEach(function (x, idx) {
        if (x === it) { kept.push(null); return; }
        var xp = L.normPath(x.path).value.toLowerCase();
        if (taken[xp]) { replaced++; clearTimeout(x.timer); x.removed = true; return; }
        kept.push(x);
      });
      var fresh = made.map(function (m) { return makeItem(m.file, m.path); });
      var merged = [];
      kept.forEach(function (x) { if (x === null) merged.push.apply(merged, fresh); else merged.push(x); });
      state.items = merged;
      it.removed = true;
      state.result = { kind: 'ok', text: T.extracted(made.length, it.file.name, dest, replaced, skipped) };
      render();
      fresh.forEach(check);
    } catch (e) {
      it.busy = false;
      setNote(it, T.zipNote);
      showResult('warn', T.extractFail(String(e && e.message || e)));
      return;
    }
    it.busy = false;
  }

  /* ---------- handing files to GitHub ---------- */
  function pageText() {
    var s = '';
    var w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        return n.parentElement && !n.parentElement.closest('#pathify-panel') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      }
    });
    while (w.nextNode()) s += w.currentNode.nodeValue + '\n';
    document.querySelectorAll('input').forEach(function (i) {
      if (!i.closest('#pathify-panel') && typeof i.value === 'string') s += i.value + '\n';
    });
    return s;
  }

  // The folder drop itself is built by bridge.js in the page's JS world (see its header).
  var bridgeSeq = 0;

  function callBridge(type, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var id = ++bridgeSeq;
      var timer = setTimeout(function () {
        window.removeEventListener('message', onMsg);
        reject(new Error(T.bridgeDown));
      }, timeoutMs || 5000);
      function onMsg(ev) {
        var d = ev.data;
        if (ev.source !== window || !d || d.__pathify !== 'res' || d.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (d.ok) resolve(d); else reject(new Error(d.error || 'Unknown error'));
      }
      window.addEventListener('message', onMsg);
      var msg = { __pathify: 'req', type: type, id: id };
      Object.keys(payload || {}).forEach(function (k) { msg[k] = payload[k]; });
      window.postMessage(msg, location.origin);
    });
  }

  function send() {
    var c = ctx();
    if (!c || !state.items.length) return;
    refreshValidation();
    if (state.items.some(function (it) { return it.error || it.busy; })) return;

    var expected = [], items = [];
    state.items.forEach(function (it) {
      var full = L.normPath(it.path).value;
      var rel = L.relativeTo(c.dir, full);         // path below the upload location
      var sp = L.splitPath(rel);
      expected.push(rel);
      // Root-level names starting with "." would be skipped by a folder walk: use the file input.
      items.push({ rel: rel, name: sp.name, file: it.file, flat: sp.dir === '' && sp.name.charAt(0) === '.' });
    });

    var count = items.length;
    var sending = state.items.slice();
    if (els.send) els.send.disabled = true;
    callBridge('deliver', { items: items }, 8000).then(function () {
      if (state.items.length !== sending.length || state.items.some(function (it, i) { return it !== sending[i]; })) return;
      state.items.forEach(function (it) { clearTimeout(it.timer); it.removed = true; });
      state.items = [];
      showResult('ok', T.sent(count));
      verify(expected);
    }).catch(function (e) {
      showResult('warn', String(e && e.message || e));   // files stay in the list so you can retry
    });
  }

  // Poll GitHub's list for a few seconds; warn if an expected path never shows up.
  function verify(expected) {
    var tries = 0;
    (function poll() {
      if (!ctx()) return;
      var text = pageText();
      var missing = expected.filter(function (p) { return text.indexOf(p) < 0; });
      if (!missing.length) return;
      if (++tries < 14) { setTimeout(poll, 500); return; }
      showResult('warn', T.warn(missing.slice(0, 3).join(', ') + (missing.length > 3 ? '…' : '')));
    })();
  }

  function showResult(kind, text) {
    state.result = { kind: kind, text: text };
    clearTimeout(resultTimer);
    render();
    if (kind === 'ok') {
      resultTimer = setTimeout(function () {
        if (!state.items.length) { state.result = null; render(); }
      }, 12000);
    }
  }

  /* ---------- event interception ---------- */
  // bridge.js sets this attribute while it dispatches its own drop/change events.
  function isInjecting() { return document.documentElement.hasAttribute('data-pathify-injecting'); }

  // On the upload page every file drop is ours. Limiting this to <file-attachment>
  // missed pages (such as an empty repository's) where the drop zone is built differently.
  function inScope(t) {
    return t instanceof Element || t instanceof Document;
  }

  function hasFiles(dt) {
    return !!dt && Array.prototype.indexOf.call(dt.types || [], 'Files') >= 0;
  }

  // Without preventDefault on dragover the browser refuses the drop (and would open the
  // file) anywhere GitHub has no drop zone of its own.
  function onDragOver(e) {
    if (isInjecting() || !ctx() || !hasFiles(e.dataTransfer)) return;
    if (e.target instanceof Element && e.target.closest('file-attachment')) return;
    e.preventDefault();
  }

  function onDrop(e) {
    if (isInjecting() || !ctx() || !inScope(e.target)) return;
    var dt = e.dataTransfer;
    if (!hasFiles(dt)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    document.querySelectorAll('file-attachment[hover]').forEach(function (el) { el.removeAttribute('hover'); });
    collectFromDrop(dt).then(stage).catch(function () { /* ignore */ });
  }

  function onChange(e) {
    var t = e.target;
    if (isInjecting() || !(t instanceof HTMLInputElement) || t.type !== 'file' || t.classList.contains('pathify-hidden')) return;
    if (!ctx() || t.closest('#pathify-panel')) return;
    e.stopImmediatePropagation();
    var files = Array.prototype.slice.call(t.files || []);
    t.value = '';
    stage(files.map(function (f) { return { file: f, rel: f.webkitRelativePath || f.name }; }));
  }

  document.addEventListener('dragover', onDragOver, true);
  document.addEventListener('drop', onDrop, true);
  document.addEventListener('change', onChange, true);

  /* ---------- SPA / Turbo navigation ---------- */
  var lastPath = location.pathname;
  new MutationObserver(function () {
    if (location.pathname !== lastPath) {
      lastPath = location.pathname;
      reset();
    } else if (panel && (state.items.length || state.result)) {
      mount();
    }
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
