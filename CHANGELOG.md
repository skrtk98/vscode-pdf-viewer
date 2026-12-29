# Changelog

## [Unreleased]

You can start reading a large PDF while it is still loading.

### Added
- While a PDF of 4 MB or more loads for the first time, you can scroll or jump to any page, zoom, select and copy text, and follow links. The viewer reads the parts of the file that each page needs ahead of the rest. Your selection and place in the document are kept when loading finishes. Search, the outline, thumbnails, **Copy Image** and `Ctrl+Click` to the LaTeX source still work once the whole file has loaded.

### Fixed
- While a large PDF is still loading, scrolling and zooming now draw the part that comes into view instead of leaving it blank. A zoom level chosen during loading is kept when the document opens.

---

## [1.3.0]

Large PDFs show their first page sooner.

### Added
- When you open a PDF of 4 MB or more, the first page appears before the whole file has loaded: the viewer reads the parts of the file that the page needs ahead of the rest. Search, text selection, links, the outline and thumbnails work once the whole file has loaded. When the PDF is rebuilt, the previous version stays in view until the new one has loaded, as before.

---

## [1.2.1]

Show Line in PDF finds the right spot more reliably.

### Fixed
- **Show Line in PDF (SyncTeX)** no longer marks the first page of a paragraph that continues onto the next page when the cursor is on the line that ends it; it marks the paragraph's last line.
- When the same file name exists in several directories, such as a copy in the build directory, only the file that `Ctrl+Click` would open is matched, so the right PDF answers.
- A source file opened through a symbolic link is matched with the file TeX read.
- Running the command again before the first one finishes shows only the latest line, and a PDF rebuilt during the lookup is searched again with its new SyncTeX data.
- In single-page mode, the marker disappears when you move to another page instead of staying on it.

### Internal
- Type definitions now match the minimum supported VS Code version (1.85).
- Moved to TypeScript 7.
- Split self-contained parts of the webview script into their own modules.

---

## [1.2.0]

Jump from a line of LaTeX source to the matching spot in the PDF.

### Added
- **Show Line in PDF (SyncTeX)** in the editor's context menu and the Command Palette scrolls the open PDF to where the line at the cursor was typeset and marks it briefly. It uses the same SyncTeX data and source lookup as `Ctrl+Click`, so PDFs compiled in a container or on another machine work too. When several open PDFs include the file, a visible one is used first. The command has no default keyboard shortcut; the README shows how to add one.

---

## [1.1.1]

Pages you rotate in the viewer stay rotated when the PDF is rebuilt.

### Fixed
- Pages rotated with the toolbar button keep their rotation when the PDF changes on disk and reloads, including encrypted PDFs after the password is entered again. Rotation stays with the page number; if the new version has fewer pages, rotations of the missing pages are dropped.

### Internal
- Updated MuPDF to 1.28.6.
- Applied available security fixes to development dependencies.
- Added a CI workflow that type-checks, tests and packages the extension on pushes to `main` and on pull requests.

---

## [1.1.0]

Ctrl+Click a spot in a LaTeX PDF to open the source line that produced it.

### Added
- `Ctrl+Click` (`Cmd+Click` on macOS) in the PDF opens the matching line of the LaTeX source, using the SyncTeX file next to the PDF (`<name>.synctex.gz` or `<name>.synctex`). Compile with SyncTeX enabled, for example `pdflatex -synctex=1`. Works with pdfLaTeX, XeLaTeX, LuaLaTeX, and pLaTeX or upLaTeX with dvipdfmx. When the path recorded by TeX is outside the workspace, the source is looked up in the PDF's folder and its parent folders up to the workspace folder, so PDFs compiled in a container or on another machine also work.

### Changed
- On PDFs with SyncTeX data, `Ctrl+Click` on a link now jumps to the source instead of following the link. Click without `Ctrl` to follow links.

---

## [1.0.3]

Automatic reload now works with tools that replace the PDF instead of overwriting it, such as Tinymist's PDF export.

### Fixed
- The viewer reloads when a tool writes a temporary file and renames it over the PDF. Previously this was missed for PDFs inside the workspace on Linux, including Remote-SSH, WSL and containers; macOS was probably affected too. Affected tools include Tinymist's PDF export, and `latexmk -pvc` when the PDF is made by xdvipdfmx, dvipdfmx or ps2pdf (for example XeLaTeX, or upLaTeX with dvipdfmx) and the temporary directory (usually `/tmp`) is on the same file system as the PDF.
- File events that arrive in quick succession are combined: the viewer starts reloading 150 ms after the last event, or 1 second after the first event of a burst if events keep arriving.

---

## [1.0.2]

PDFs now open in folders you have not marked as trusted, and the extension is smaller to download.

### Fixed
- PDFs open in Restricted Mode. Previously the extension was disabled in untrusted folders, so PDFs there could not be viewed. In Restricted Mode, the `pdfViewer.renderResolution` setting is taken only from your user settings.
- Links in a PDF open only when they point to web pages (`http`, `https`) or email addresses (`mailto`). Links to local files or other programs are ignored, so a crafted PDF cannot launch them.
- Automatic reload watches the PDF on the same file system it was opened from, including virtual file systems provided by other extensions. Previously the watcher was always created on the local disk.
- Automatic reload works for file names containing characters such as `[` and `]`, and no longer reloads when a similarly named file changes.
- Malformed link addresses in a PDF are ignored instead of causing an error.
- Out-of-range or invalid values for `pdfViewer.defaultZoom` and `pdfViewer.renderResolution` are limited to 0.1–16 and 48–384 instead of breaking the view.

### Changed
- The extension package no longer includes the README demo images, making the download about 1.3 MB smaller.
- Rewrote the Marketplace description and README introduction around reading LaTeX and Typst output, and added instructions for making MuPDF Viewer the default PDF editor when other PDF extensions are installed.
- Settings now describe their allowed ranges.

---

## [1.0.1]

Large PDFs open much faster over Remote-SSH, and a progress bar shows how much of the file has loaded.

### Fixed
- Opening a large PDF on a remote machine no longer takes minutes: a 48 MB file that took over a minute now loads at the speed of the connection. The extension host also stays responsive while the file loads.
- Reloading a PDF that changed on disk always shows the new contents, even when an older load finishes late.
- Entering a password for an encrypted PDF no longer transfers the file again, and a password entered just before the file changes is not applied to the new version.
- The "No outline" message is styled correctly instead of being blocked by the viewer's security policy.

### Added
- While a PDF loads, the status message shows the loaded size and fills as a progress bar.

### Internal
- Applied available security fixes to development dependencies, including Vitest 5, esbuild 0.28 and ovsx 1.3.0.

---

## [1.0.0]

The first stable release of MuPDF Viewer. It updates the bundled MuPDF engine with security fixes for crafted PDFs; there are no other user-visible changes from 0.0.8.
Versions 0.0.1–0.0.8 were pre-stable development releases.

### What's included
- Read PDFs in a VS Code editor tab, rendered by MuPDF compiled to WebAssembly.
- Zoom around the mouse cursor with `Ctrl+Wheel` or `Right mouse button+Wheel`.
- Switch between continuous scrolling and single-page reading.
- Reload automatically when the PDF changes on disk — keep LaTeX or Typst output beside its source.
- Navigate with the outline, thumbnails, page numbers, and internal or external links.
- Search incrementally, select and copy text, copy images as PNG, rotate pages, and open password-protected PDFs.

### Security
- Updated MuPDF from 1.27.0 to 1.28.1, which includes upstream fixes for memory-safety issues triggered by crafted PDFs (including CVE-2026-25556 and CVE-2026-3308).

### Internal
- Applied available security fixes to development dependencies.

---

## [0.0.8]

A reliability release: highlights, selections, and link clicks now line up with what is drawn on screen — including rotated and zoomed pages — and reloading keeps your zoom.

### Fixed
- Search highlights, text selection, and image right-click targets line up with the rendered page, including rotated pages and fractional zoom levels.
- Links work in both continuous-scroll and single-page views.
- Reloading a changed PDF keeps your zoom level and resolution settings, including while you enter a password.
- Old selections are cleared when the document is reloaded.
- Search highlights clear correctly in continuous view, and moving between results while a search is still running no longer skips matches.
- Thumbnails appear for password-protected PDFs and stay correct after rapid reloads.
- Page rendering recovers cleanly when a tile fails to render.

### Internal
- Expanded regression tests to 60, covering real MuPDF rendering output, rotation, fractional zoom, reloads, links, search, and encrypted thumbnails.

---

## [0.0.7]

Documentation and release-process update; no changes to the viewer itself.

### Changed
- Rewrote the English and Japanese READMEs around reading PDFs and working with generated documents, with screenshots and zoom and reload demos.
- Improved the Marketplace description, categories, keywords, and project links so the extension is easier to find.

### Internal
- Releases are now built, tested, and published automatically from tags through GitHub Actions.
- Fixed a TypeScript type error in the image-copy code; behavior is unchanged.

---

## [0.0.6]

Documentation update; no changes to the viewer itself.

### Changed
- The READMEs now cover zooming with the right mouse button, link navigation, and automatic reload, and use the current name "MuPDF Viewer".

---

## [0.0.5]

Zoom without reaching for the keyboard.

### Added
- Hold the right mouse button and scroll to zoom around the cursor, in addition to `Ctrl+Wheel`.

---

## [0.0.4]

The extension now has its own icon.

### Added
- Extension icon in the Extensions view and Marketplace.
- Marketplace keywords `pdf` and `viewer` so the extension shows up in searches.

---

## [0.0.3]

Search highlights now appear on the matching text.

### Fixed
- Search highlights were drawn at the wrong vertical position on the page.

---

## [0.0.2]

The extension is now called MuPDF Viewer, and two reload and zoom bugs are fixed.

### Changed
- Renamed from "PDF Previewer" to "MuPDF Viewer".
- License changed from MIT to AGPL-3.0, as required by MuPDF's license.

### Fixed
- Automatic reload no longer fails with a "key not in dict" error on PDFs whose outline contains web links.
- The Fit Width button no longer also highlights Fit Page when both give the same zoom level.

---

## [0.0.1]

The first public release: a MuPDF-powered PDF viewer inside VS Code.

### Added
- PDF rendering with MuPDF compiled to WebAssembly, sharp on HiDPI and Retina displays.
- Continuous scrolling and single-page modes.
- Zoom with the mouse wheel, toolbar buttons, Fit Width, Fit Page, or a typed percentage.
- Text selection and copy with `Ctrl+C`.
- Incremental search with previous and next navigation.
- Collapsible outline sidebar and a thumbnail sidebar.
- Rotate individual pages by 90°.
- Internal and external link navigation.
- Copy images as PNG from the right-click menu.
- Password-protected PDFs.
- Automatic reload when the file changes on disk.
- Settings `pdfViewer.defaultZoom` and `pdfViewer.renderResolution`.
