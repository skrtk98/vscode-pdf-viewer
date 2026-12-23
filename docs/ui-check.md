# Checking the extension in a real VS Code window

The automated tests mock VS Code. This procedure runs the development checkout in a real window on a virtual display, so it also works on a Linux machine without a screen.
It needs Xvfb, curl and Node.js 22 or later.

Start VS Code with its own profile, outside the repository:

```sh
npm ci
npm run build
dir=$(mktemp -d)
mkdir -p "$dir/vscode" "$dir/user/User" "$dir/extensions"
curl -fsSL https://update.code.visualstudio.com/latest/linux-x64/stable | tar xz -C "$dir/vscode" --strip-components=1
cat > "$dir/user/User/settings.json" <<'JSON'
{
  "security.workspace.trust.enabled": false,
  "workbench.startupEditor": "none",
  "window.restoreWindows": "none",
  "update.mode": "none",
  "telemetry.telemetryLevel": "off"
}
JSON
cp -r test/fixtures "$dir/workspace"

Xvfb :77 -screen 0 1600x1000x24 & xvfb=$!
DISPLAY=:77 "$dir/vscode/code" --no-sandbox --disable-gpu \
  --user-data-dir="$dir/user" --extensions-dir="$dir/extensions" \
  --extensionDevelopmentPath="$PWD" --remote-debugging-port=9333 \
  "$dir/workspace" & vscode=$!
```

`--no-sandbox` and the debugging port are for this throwaway profile only. While it runs, any local process can control the window through the port.

Once the window is up, open a PDF through Quick Open and take a screenshot:

```sh
node scripts/ui-check/vscode-cdp.mjs '[
  {"key":"p","code":"KeyP","vk":80,"mods":2}, {"wait":800},
  {"type":"synctex/main.pdf"}, {"wait":1500},
  {"key":"Enter","code":"Enter","vk":13}, {"wait":4000},
  {"shot":"/tmp/window.png"}
]'
```

Read the position of a word from the screenshot, then Ctrl+click it:

```sh
node scripts/ui-check/vscode-cdp.mjs '[{"click":[645,387],"mods":2}, {"wait":2000}, {"shot":"/tmp/window.png"}]'
```

The text "This sentence lives in an included file." should open line 2 of `chapters/part.tex`.
The status bar shows the line.

- Recent versions of VS Code show a welcome dialog in a new profile. Take a screenshot first and close it (its close button, or **Continue without Signing In**) before sending other input.
- If VS Code asks which of several default editors to use for PDFs, choose **Keep MuPDF Viewer**.
- Open the PDF through the window rather than on the command line: a PDF passed at startup can open in the text editor before the extension is registered.
- When testing coordinates, use pages with text in several places. The lookup falls back to the nearest text, so a page with a single line passes even when the position is wrong.
- Extension host logs are in `$dir/user/logs`.

Stop it with `kill $vscode $xvfb` and delete `$dir`.

## Forward search

Open `synctex/main.tex` beside the PDF through Quick Open, put the cursor on a line, and run **MuPDF Viewer: Show Line in PDF (SyncTeX)** from the Command Palette (`Ctrl+Shift+P`).
Take the screenshot within 2 seconds, while the marker is shown.

## Recompiling and reloading

The window shows the copy in `$dir/workspace`, so compile that copy.
Define `tex` as in [synctex.md](synctex.md#test-fixtures), edit `$dir/workspace/synctex/main.tex`, and run:

```sh
tex "$dir/workspace/synctex" 'pdflatex -synctex=1 main.tex'
```

## Checking a packaged VSIX

`--extensionDevelopmentPath` loads the checkout, so it does not notice files missing from the package.
Before a release, install the VSIX into the same profile and start VS Code with the command above without `--extensionDevelopmentPath`:

```sh
npm run package
"$dir/vscode/bin/code" --user-data-dir="$dir/user" --extensions-dir="$dir/extensions" \
  --install-extension mupdf-viewer-X.Y.Z.vsix
```
