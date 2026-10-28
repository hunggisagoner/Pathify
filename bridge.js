/* Pathify — page-world bridge (manifest: "world": "MAIN").
 *
 * WHY THIS FILE EXISTS
 * Chrome runs content scripts in an isolated JavaScript world. DOM nodes are
 * shared with the page, but JavaScript objects are not: a property that the
 * isolated script adds to a DataTransfer or File (such as a synthetic `items`
 * tree or `webkitRelativePath`) is invisible to GitHub's own code, which then
 * sees plain files with no folders. So the fake folder drop has to be built and
 * dispatched from this script, which runs in the same world as GitHub's code.
 *
 * content.js talks to this file with window.postMessage:
 *   { __pathify: 'req', id, type: 'ping' }
 *   { __pathify: 'req', id, type: 'deliver', items: [{ rel, name, file, flat }] }
 * and gets { __pathify: 'res', id, ok, error } back.
 */
(function () {
  'use strict';
  if (window.__pathifyBridge) return;
  window.__pathifyBridge = true;

  var FLAG = 'data-pathify-injecting';   // tells content.js to ignore our own events

  // FileSystem-entry look-alikes, shaped like what a real folder drop yields.
  function fileEntry(file, fullPath) {
    return {
      isFile: true, isDirectory: false, name: file.name, fullPath: fullPath, _file: file,
      file: function (ok) { Promise.resolve().then(function () { ok(file); }); }
    };
  }

  function dirEntry(name, fullPath, kids) {
    return {
      isFile: false, isDirectory: true, name: name, fullPath: fullPath,
      createReader: function () {
        var done = false;
        return {
          readEntries: function (ok) {
            var batch = done ? [] : kids;
            done = true;
            Promise.resolve().then(function () { ok(batch); });
          }
        };
      }
    };
  }

  // [{ relDir: 'a/b', file }] -> { dirs: Map, files: [] }
  function buildTree(entries) {
    var rootNode = { dirs: new Map(), files: [] };
    entries.forEach(function (e) {
      var node = rootNode;
      if (e.relDir) {
        e.relDir.split('/').forEach(function (seg) {
          if (!node.dirs.has(seg)) node.dirs.set(seg, { dirs: new Map(), files: [] });
          node = node.dirs.get(seg);
        });
      }
      node.files.push(e.file);
    });
    return rootNode;
  }

  function entriesOf(node, prefix) {
    var out = [];
    node.dirs.forEach(function (child, name) {
      var full = prefix + '/' + name;
      out.push(dirEntry(name, full, entriesOf(child, full)));
    });
    node.files.forEach(function (f) { out.push(fileEntry(f, prefix + '/' + f.name)); });
    return out;
  }

  // A stand-in for the DataTransfer of a real folder drop. It is a REAL
  // DataTransfer (so `instanceof DataTransfer` checks pass) whose `items` is
  // replaced by the synthetic entry tree.
  function makeTransfer(roots, flatFiles) {
    var items = roots.map(function (en) {
      return {
        kind: 'file',
        type: '',
        webkitGetAsEntry: function () { return en; },
        getAsFile: function () { return en._file || null; },
        getAsString: function () { /* files only */ }
      };
    });
    try {
      var dt = new DataTransfer();
      flatFiles.forEach(function (f) { dt.items.add(f); });
      Object.defineProperty(dt, 'items', { value: items, configurable: true });
      return dt;
    } catch (e) {
      return { types: ['Files'], files: flatFiles, items: items, dropEffect: 'copy', effectAllowed: 'all' };
    }
  }

  function makeDropEvent(transfer) {
    var ev = null;
    try { ev = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }); } catch (e) { ev = null; }
    if (!ev || ev.dataTransfer !== transfer) {
      ev = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'dataTransfer', { value: transfer });
    }
    return ev;
  }

  // Files through the page's own <input type=file> (the "choose your files" path).
  // Used for root-level names starting with "." that a folder walk would skip.
  function deliverViaInput(fa, files) {
    var input = (fa && fa.querySelector('input[type=file]')) ||
      document.querySelector('input[type=file]:not(.pathify-hidden)');
    if (!input) throw new Error('GitHub\'s upload input was not found on this page.');
    var dt = new DataTransfer();
    files.forEach(function (f) { dt.items.add(f); });
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function withRelPath(file, name, rel) {
    var f = new File([file], name, { type: file.type, lastModified: file.lastModified });
    try { Object.defineProperty(f, 'webkitRelativePath', { value: rel, configurable: true }); } catch (e) { /* ignore */ }
    return f;
  }

  function deliver(items) {
    var all = [], tree = [], flat = [];
    items.forEach(function (it) {
      var rel = String(it.rel);
      var i = rel.lastIndexOf('/');
      var dir = i < 0 ? '' : rel.slice(0, i);
      var f = withRelPath(it.file, it.name, rel);
      all.push(f);
      if (it.flat) flat.push(f);
      else tree.push({ relDir: dir, file: f });
    });

    document.documentElement.setAttribute(FLAG, '');
    try {
      var fa = document.querySelector('file-attachment');
      if (!fa) {
        // No <file-attachment> on the page: only file names can carry over.
        deliverViaInput(null, all);
        return;
      }
      if (tree.length) {
        if (!fa.hasAttribute('directory')) fa.setAttribute('directory', '');
        var transfer = makeTransfer(entriesOf(buildTree(tree), ''), tree.map(function (e) { return e.file; }));
        fa.dispatchEvent(makeDropEvent(transfer));
      }
      if (flat.length) deliverViaInput(fa, flat);
    } finally {
      document.documentElement.removeAttribute(FLAG);
    }
  }

  function reply(id, ok, error) {
    window.postMessage({ __pathify: 'res', id: id, ok: ok, error: error || null }, location.origin);
  }

  window.addEventListener('message', function (ev) {
    var d = ev.data;
    if (ev.source !== window || !d || d.__pathify !== 'req') return;
    if (d.type === 'ping') { reply(d.id, true); return; }
    if (d.type === 'deliver') {
      try {
        deliver(d.items || []);
        reply(d.id, true);
      } catch (e) {
        reply(d.id, false, String(e && e.message || e));
      }
    }
  });
})();
