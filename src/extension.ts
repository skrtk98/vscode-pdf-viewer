import * as vscode from 'vscode';
import { PdfEditorProvider } from './PdfEditorProvider';

/**
 * Called by VS Code when the extension is first activated.
 *
 * Registers {@link PdfEditorProvider} as a custom read-only editor for the
 * `pdfViewer.pdfEditor` view type declared in `package.json`, and the forward
 * search command.
 * The webview context is retained when the panel is hidden so that scroll
 * position and zoom level survive tab switches.
 *
 * @param context - The extension context supplied by VS Code.
 */
export function activate(context: vscode.ExtensionContext): void {
  const provider = new PdfEditorProvider(context);
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      'pdfViewer.pdfEditor',
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    // Run from the Command Palette while the PDF has focus, there is no active text editor; the
    // source beside the PDF is then the only visible text editor.
    vscode.commands.registerCommand('pdfViewer.syncTexForward', () => {
      const visible = vscode.window.visibleTextEditors;
      return provider.syncTexForward(vscode.window.activeTextEditor ?? (visible.length === 1 ? visible[0] : undefined));
    }),
  );
}

/**
 * Called by VS Code when the extension is deactivated.
 *
 * No cleanup is required because all disposables are tracked via
 * `context.subscriptions` in {@link activate}.
 */
export function deactivate(): void {}
