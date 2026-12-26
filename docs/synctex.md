# SyncTeX notes

Background for the inverse search (Ctrl+click in the PDF opens the LaTeX source) added in 1.1.0, and the forward search (from a source line to the PDF) added in 1.2.0.
The comments in [`src/synctex.ts`](../src/synctex.ts) describe the file format and the lookup rules; this file records why the rules look that way, what was checked, and what does not work.

## Where the code is

- `src/viewer.ts`: `handlePageClick` sends `syncTexInverse` to the extension host. `syncTexPoint` converts MuPDF page coordinates to points from the top-left of the MediaBox by inverting the page transform, so `/Rotate` and CropBox are handled.
- `src/PdfEditorProvider.ts`: `syncTexInverse` loads and caches the SyncTeX file, checks that it matches the PDF, finds the source file, and opens it.
- `src/synctex.ts`: parsing, lookup in both directions, and the order in which source paths are tried. It does not depend on VS Code.
- Forward search: the command `pdfViewer.syncTexForward` calls `PdfEditorProvider.syncTexForward`, which asks each open viewer in turn. A viewer whose SyncTeX data includes the file (`inputTagsForFile`) finds the rectangle with `syncTexForward` and sends `syncTexForward` to the webview. There `showSyncTexTarget` converts the rectangle with `syncTexRectToPage`, the inverse of `syncTexPoint`, and draws a marker that disappears after 2 seconds.

## Why the lookup differs from `synctex edit`

Words have no records of their own in a SyncTeX file, so the line has to be inferred from nearby records.
Which record is reliable was determined by comparing real output with the source:

- **Text with spaces:** the kern or glue after a word carries that word's line. The lookup takes the first such record to the right of the point. `x` records are not reliable here.
- **Chinese and Japanese text:** the `x` record at the end of a run carries its line, while glue near punctuation can carry the line of the enclosing box. The viewer reports whether the character under the pointer is CJK, and the lookup switches rules.
- **The line of the box itself** is where TeX finished the paragraph, often the blank line after it. The extension host therefore moves from a blank target line to the nearest text up to three lines above.

With the TeX Live 2022 command-line tool, `synctex edit` returned the previous source line for some words that begin a source line, such as "span" in `test/fixtures/synctex`. The rules above return the correct line.

## SyncTeX newer than the PDF

In a DVI build, TeX writes the SyncTeX file before dvipdfmx writes the PDF.
A click in between would look up the old page in new data.
The jump is refused with a message when the SyncTeX file is more than 2 seconds newer than the PDF and was written less than 30 seconds ago.

- 2 seconds: with pdfLaTeX, XeLaTeX, LuaLaTeX and latexmk, the two files were written within 1 ms of each other.
- 30 seconds: files copied without their timestamps can stay out of order, and must not be blocked forever.
- A SyncTeX time in the future means the file system clock is ahead, so the check is skipped.

## Known limitations

- If `\end{document}` directly follows a paragraph, the last characters of a Japanese paragraph can map to the `\end{document}` line.
- pLaTeX and upLaTeX do not record some source lines that continue a paragraph. The jump goes to a nearby recorded line; `synctex edit` gives the same result. `三行目` in `test/fixtures/synctex-ja` is an example.
- Text inside a PDF form (for example, some TikZ transparency effects) maps to the line of the box that places the form.
- In a DVI build, a click before dvipdfmx finishes is not detected if the old PDF was written within 2 seconds of the new SyncTeX file, if dvipdfmx takes more than 30 seconds, or if the file system clock is behind.
- A SyncTeX file that is incomplete while being copied gives a decompression error instead of the "newer than the PDF" message.

## What was checked

With TeX Live 2022 on Debian 12, word positions taken from the PDF were looked up for pdfLaTeX, XeLaTeX, LuaLaTeX, `latexmk -pdf`, and pLaTeX and upLaTeX with dvipdfmx.
Apart from the limitations above, they mapped to the correct lines.

In a real VS Code window on Linux ([how](ui-check.md)), these worked with 1.1.0:

- jumps to the main file and an `\input` file, and reuse of the editor group that already shows a source
- the message for a PDF without SyncTeX data
- jumps after a recompile and automatic reload, with latexmk and with upLaTeX and dvipdfmx
- the message between `uplatex` and `dvipdfmx`
- pages with `/Rotate 90` or a CropBox, with and without the viewer's rotate button

Forward search was checked the same way in 1.2.0: lines of the main file on both pages, a page rotated with the viewer's button, the editor context menu, and the Command Palette while the PDF has focus.

Not checked in a real window: macOS (`Cmd+click`) and Windows.

## Test fixtures

The recorded paths start with `/work/./`, so compile in a container with the sources mounted at `/work`:

```sh
docker build -t mupdf-viewer-tex - < scripts/ui-check/tex.Dockerfile
tex() { docker run --rm --user "$(id -u):$(id -g)" -v "$1:/work" mupdf-viewer-tex sh -c "$2"; }

tex "$PWD/test/fixtures/synctex" 'pdflatex -synctex=1 main.tex'
tex "$PWD/test/fixtures/synctex-ja" 'uplatex -synctex=1 main.tex && uplatex -synctex=1 main.tex && dvipdfmx main.dvi'
tex "$PWD/test/fixtures/synctex-ja-par" 'uplatex -synctex=1 main.tex && dvipdfmx main.dvi'
```

This reproduces the SyncTeX data of the committed fixtures exactly.
Delete the `.aux`, `.log` and `.dvi` files afterwards.

## Forward search

### Which typeset line

Forward search returns one typeset line: the first line box, in page order, that directly holds a kern, glue, math or current-point record of the source line.
Every line box of a paragraph also holds a current-point record with the line where TeX finished the paragraph, usually the blank line after it (`x1,7` at the start of each line in `test/fixtures/synctex`).
Those records are ignored unless nothing else matches on any page, and a line that only has them maps to the paragraph's last typeset line, which can be on a later page than its first.

A source line without records (a comment, `\input`, or a pLaTeX continuation line) uses the nearest earlier line with records.
The command also moves from a blank cursor line to the text up to three lines above, as inverse search does.

### Matching the source file

A recorded input matches the editor's file when its first `sourcePathCandidates` entry that exists is that file: the file inverse search would open.
A file of the same name in a later candidate directory, such as a copy in the output directory, does not match.
Inputs outside the project (the files of the TeX distribution) are looked up only when they have the same file name; inputs in the project are always looked up, since one can be a link with another name.
For local files the paths are compared after resolving symbolic links, so a source opened through a link still matches.
A project folder opened through a link, whose files TeX recorded by their real path under another name, is not matched: those inputs look outside the project and are only checked by name.
The file must be on the same file system (URI scheme and authority) as the PDF.

### Choosing the PDF and the version

Visible viewers are tried first, then the most recently active.
The first one whose SyncTeX data includes the file answers, even if it finds no position.
A viewer that is not visible is revealed without taking focus.

The host sends the load ID of the PDF version that was current when it read the SyncTeX data.
If the PDF changes while the files are read, the lookup starts again with the new data, up to three times; after that it gives up without a message.
Only the latest request is shown: a request that finishes after a newer one does nothing, and a new request tells every viewer to drop a position still waiting for a PDF version to load.
If the webview is still loading that version, it keeps the rectangle and shows it when the load finishes, so a position from new SyncTeX data is not drawn on the old PDF.
The "SyncTeX newer than the PDF" check applies as for inverse search.

### Keyboard shortcut

There is no default shortcut. LaTeX Workshop binds `Ctrl+Alt+J` (`Cmd+Alt+J` on macOS) to its own forward search in LaTeX files. When several bindings match a key, VS Code runs only one of them, so a second default binding for the same key would leave one command unreachable without the user choosing which. A binding in the user's `keybindings.json` takes precedence over both, which is what the README suggests.

### Not done

Build integration and Typst support were considered and left out: build tools already cover the first, and Typst does not write SyncTeX files.
