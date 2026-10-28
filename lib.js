/* Pure path helpers (no DOM) — shared by content.js and the node tests. */
(function (root) {
  'use strict';

  // Normalise a path typed by the user ("a\b//c.txt" -> "a/b/c.txt").
  // Returns { value: 'a/b/c.txt', error: null | 'dotdot' | 'git' }.
  function normPath(input) {
    var raw = String(input == null ? '' : input).replace(/\\/g, '/');
    var out = [];
    var parts = raw.split('/');
    for (var i = 0; i < parts.length; i++) {
      var seg = parts[i].trim();
      if (!seg || seg === '.') continue;
      if (seg === '..') return { value: '', error: 'dotdot' };
      if (seg.toLowerCase() === '.git') return { value: '', error: 'git' };
      out.push(seg);
    }
    return { value: out.join('/'), error: null };
  }

  // 'a/b/c.txt' -> { dir: 'a/b', name: 'c.txt' }
  function splitPath(rel) {
    var p = String(rel || '').replace(/\\/g, '/').replace(/^\/+/, '');
    var i = p.lastIndexOf('/');
    return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i), name: p.slice(i + 1) };
  }

  function joinPath() {
    var parts = [];
    for (var i = 0; i < arguments.length; i++) {
      if (arguments[i]) parts.push(arguments[i]);
    }
    return parts.join('/').replace(/\/{2,}/g, '/');
  }

  // Is `dir` equal to, or inside, `base`? ('' base = repo root = everything)
  function isUnder(base, dir) {
    return base === '' || dir === base || dir.indexOf(base + '/') === 0;
  }

  // Path of `dir` relative to `base` ('' when equal). Caller must check isUnder first.
  function relativeTo(base, dir) {
    if (base === '') return dir;
    if (dir === base) return '';
    return dir.slice(base.length + 1);
  }

  // Validate one list item ({ path }) against the upload location `base` and the other items.
  // Returns an error code or null.
  // codes: dotdot, git, empty, no_name, outside, dup
  function validatePath(item, base, all) {
    var raw = String(item.path == null ? '' : item.path).replace(/\\/g, '/').trim();
    var n = normPath(raw);
    if (n.error) return n.error;
    if (!n.value) return 'empty';
    if (/\/\s*$/.test(raw)) return 'no_name';
    var sp = splitPath(n.value);
    if (!isUnder(base || '', sp.dir)) return 'outside';
    var mine = n.value.toLowerCase();
    for (var i = 0; i < all.length; i++) {
      var o = all[i];
      if (o === item) continue;
      var on = normPath(o.path);
      if (!on.error && on.value && on.value.toLowerCase() === mine) return 'dup';
    }
    return null;
  }

  // True when any segment of the path starts with "." (GitHub's uploader skips
  // hidden entries when it walks a dropped folder tree).
  function hasHiddenSegment(path) {
    var n = normPath(path);
    if (n.error || !n.value) return false;
    var segs = n.value.split('/');
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].charAt(0) === '.') return true;
    }
    return false;
  }

  // Build a tree {dirs: Map(name -> node), files: [file]} from
  // [{ relDir: 'a/b', file }] — used to fake a dropped folder structure.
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

  // If every path lives inside one shared top-level folder, return that
  // folder's name ('' otherwise). Used to strip "project-main/" from zips.
  function commonRoot(paths) {
    if (!paths.length) return '';
    var first = null;
    for (var i = 0; i < paths.length; i++) {
      var segs = paths[i].split('/');
      if (segs.length < 2) return '';
      if (first === null) first = segs[0];
      else if (segs[0] !== first) return '';
    }
    return first || '';
  }

  // Files that only exist because of the OS / archiver, never wanted in a repo.
  function isJunk(path) {
    var p = String(path || '');
    if (/(^|\/)__MACOSX(\/|$)/.test(p)) return true;
    var name = splitPath(p).name.toLowerCase();
    return name === '.ds_store' || name === 'thumbs.db' || name === 'desktop.ini';
  }

  var api = {
    normPath: normPath,
    splitPath: splitPath,
    joinPath: joinPath,
    isUnder: isUnder,
    relativeTo: relativeTo,
    validatePath: validatePath,
    hasHiddenSegment: hasHiddenSegment,
    buildTree: buildTree,
    commonRoot: commonRoot,
    isJunk: isJunk
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PATHIFY_LIB = api;
})(typeof self !== 'undefined' ? self : globalThis);
