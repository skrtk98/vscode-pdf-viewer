# SyncTeX notes

Background for the inverse search (Ctrl+click in the PDF opens the LaTeX source) added in 1.1.0.
The comments in [`src/synctex.ts`](../src/synctex.ts) describe the file format and the lookup rules; this file records why the rules look that way, what was checked, and what does not work.

## Where the code is

- `src/viewer.ts`: `handlePageClick` sends `syncTexInverse` to the extension host. `syncTexPoint` converts MuPDF page coordinates to points from the top-left of the MediaBox by inverting the page transform, so `/Rotate` and CropBox are handled.
- `src/PdfEditorProvider.ts`: `syncTexInverse` loads and caches the SyncTeX file, checks that it matches the PDF, finds the source file, and opens it.
- `src/synctex.ts`: parsing, lookup, and the order in which source paths are tried. It does not depend on VS Code.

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

Not checked in a real window: macOS (`Cmd+click`) and Windows.

Rotation applied with the viewer's button is reset when the PDF reloads. This is the existing behavior of the viewer, not part of SyncTeX.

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

Jumping from the source to the PDF is planned in [issue #1](https://github.com/skrtk98/vscode-pdf-viewer/issues/1).
Build integration and Typst support were considered and left out: build tools already cover the first, and Typst does not write SyncTeX files.
