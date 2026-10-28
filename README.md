# Pathify

A Chrome extension (Manifest V3, v1.1.0) that hooks into GitHub's upload page
(`github.com/{owner}/{repo}/upload/{branch}[/folder]`) and lets you edit the
**path** of every file (`folder/sub-folder/file-name.ext`) before it is added to
your commit. If a folder does not exist, GitHub creates it when you commit.
Archives (zip, 7z, tar, tar.gz, tar.bz2, tar.xz …) can be extracted in the browser and merged into your project.

## Install
1. Download the extension at [Release](https://github.com/itzhunggisagoner/Pathify/releases) page.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and choose the `pathify` zip.
4. If you are updating, click the reload icon on the extension card and refresh the GitHub tab.
5. Open a repo, choose *Add file → Upload files*, then drop or pick files as usual.

Requires Chrome 111 or newer (the page bridge uses `"world": "MAIN"`; gzip/deflate use the built-in `DecompressionStream`).

## How it works
- Dropped or picked files are intercepted before GitHub sees them and listed in a panel under the drop zone.
- Each file has **one path box**: `folder/file-name.ext`. Dropping a whole folder pre-fills its sub-folders.
- The folder part of each path is checked against your repo (using your signed-in session) and tagged **Folder exists** or **New folder**.
- **Apply to all** moves every file into a folder you type, keeping their sub-folders.
- **Send to GitHub** passes the files to GitHub's own uploader with the new paths. Then press Commit as usual.
- The panel is built from GitHub's own Primer classes and CSS variables, so it follows light, dark, dimmed, high-contrast and auto themes.
- Press the **?** button in the panel header for an in-page explanation of every control.

## Archives
Supported: **.zip, .7z, .tar, .tar.gz / .tgz, .tar.bz2 / .tbz2, .tar.xz / .txz** and single-file **.gz, .bz2, .xz**.

- Drop or pick an archive and its row shows an **Extract** button.
- Extract unpacks the archive in your browser and replaces the row with its files, so they merge into your project.
- Files are extracted into the folder shown in the archive's own path (edit that path first to extract somewhere else).
- **Remove the top-level folder** (on by default) strips a single shared root such as `my-project-main/`.
- `__MACOSX/`, `.DS_Store`, `Thumbs.db`, symlinks, encrypted entries and unsafe paths (`..`, `.git`) are skipped.
- If an extracted path matches a file already in the list, the extracted file replaces it. A file that already exists in the repo is overwritten when you commit.
- Don't want to extract? Leave the row alone and the archive is uploaded as a normal file.

7z support covers LZMA, LZMA2, BZip2, Deflate and Copy, with the BCJ (x86, ARM, ARM-Thumb, PowerPC, SPARC) and Delta filters, solid archives and encoded headers. CRC checks run on every 7z file.

Not supported (the row shows a clear message): RAR, password-protected archives, 7z with PPMd or BCJ2, 7z/zip archives that use other exotic methods.

The whole archive is decoded in memory by plain JavaScript (no WebAssembly), so a very large solid archive can make the tab pause for a few seconds and uses roughly its unpacked size in RAM. Typical speed is about 30 MB/s for LZMA.

## Limits
- The path starts at the repo root. If you opened `/upload/main/docs`, files can only go into `docs` or its sub-folders; open the upload page at the repo root to use any folder.
- `..` and `.git` are not allowed.
- GitHub's uploader skips names that start with `.` when it walks a dropped folder. Root-level dotfiles (e.g. `.gitignore`) are sent through the normal file input instead; dotfiles inside folders (e.g. `.github/…`) show a note and may need to be added another way if GitHub's list does not show them.
- GitHub's web uploader may reject more than 100 files at once; the panel shows a notice above that.
- A branch name containing `/` in the upload URL is read as a single segment.

## License
-  This project is licensed  under `Apache-2.0 license` see `LICENSE`.
