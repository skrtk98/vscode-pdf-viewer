# MuPDF Viewer

[English](README.md) | 日本語

[![Visual Studio Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-MuPDF%20Viewer-007ACC)](https://marketplace.visualstudio.com/items?itemName=skrtk98.mupdf-viewer)
[![Open VSX](https://img.shields.io/open-vsx/v/skrtk98/mupdf-viewer)](https://open-vsx.org/extension/skrtk98/mupdf-viewer)

LaTeX や Typst の出力が更新されると自動で再読み込みする、VS Code 用の PDF ビューアです。マウス位置を基点としたズーム、検索、アウトラインからのページ移動に対応しています。
描画には、WebAssembly にコンパイルした [MuPDF](https://github.com/ArtifexSoftware/mupdf) を使っています。

![MuPDF Viewer in VS Code](media/demo-overview.png)

## MuPDF Viewer を選ぶ理由

生成した PDF をソースファイルの隣に開いて、作業中に確認できます。
LaTeX や Typst などで文書を再ビルドすると、ディスク上の PDF の更新に応じて表示が再読み込みされます。
ビルドには普段のツールを使い、MuPDF Viewer で閲覧とページ移動を行えます。

大きな PDF もすぐに開けます。最初のページは、ファイル全体を待たずに、表示に必要な部分を読み込んだ時点で表示します。残りを読み込んでいる間も、ほかのページへのスクロールや移動、テキストの選択とコピー、リンクの操作ができます。検索、アウトライン、サムネイルは、ファイル全体を読み込むと使えるようになります。Remote-SSH 越しでも回線の速度でファイルを読み込み、読み込みの進み具合を表示します。

## 主な機能

- **自動再読み込み**：開いている PDF がディスク上で変更されると表示を更新。
- **LaTeX ソースと PDF の相互ジャンプ**：PDF 上の位置を `Ctrl+クリック` すると、その部分を生成したソースの行を開く。ソースの行から PDF 上の位置を表示することもできる（SyncTeX）。
- **マウス位置を基点としたズーム**：`Ctrl+ホイール` または `マウス右ボタン+ホイール` で拡大縮小。
- **2 つの表示モード**：連続スクロールと単ページ表示を切り替え。
- **大きな PDF も高速に表示**：ファイル全体を読み込む前に最初のページを表示。Remote-SSH 越しでも、進み具合を表示しながら読み込み。
- **制限モードでも利用可能**：信頼済みにしていないフォルダの PDF も表示。
- **ナビゲーション**：アウトライン、サムネイル、ページ番号、PDF 内の内部リンクと外部リンクに対応。
- **検索とテキスト選択**：文書全体の検索、テキストの選択とコピー。
- **画像コピーと回転**：画像を PNG としてコピーし、ページ単位で回転。

## デモ

右ボタンを押しながらホイールを回すと、数式の上に置いたマウス位置を基点にズームできます。

![右ボタンとホイールによるマウス位置を基点としたズーム](media/demo-zoom.gif)

Typst ソースを編集して再ビルドすると、隣に開いた PDF の表示が自動更新されます。

![左右に開いた Typst ソースの編集と PDF の自動再読み込み](media/demo-auto-reload.gif)

アウトラインを表示しながら文書全体を検索できます。

![検索結果のハイライトとアウトラインによるページ移動](media/demo-search.png)

## 使い方

VS Code で任意の `.pdf` ファイルを開くと、カスタムエディタとして自動的にビューワーが起動します。
ファイルがディスク上で変更された場合も自動的に再読み込みされます。

### 表示モード

ツールバーの **スクロール/単ページ** 切り替えボタンで以下のモードを切り替えられます。

- **スクロールモード**（デフォルト）：全ページを連続表示
- **単ページモード**：1 ページずつ表示

### ズーム

| 操作 | 動作 |
|------|------|
| `Ctrl+ホイール` | マウス位置を基点にズームイン/アウト |
| `マウス右ボタン+ホイール` | マウス位置を基点にズームイン/アウト |
| `+` / `=` | ズームイン |
| `-` | ズームアウト |
| 幅に合わせるボタン | コンテナ幅に合わせてスケール |
| ページに合わせるボタン | ページ全体が収まるようにスケール |
| ズーム入力欄 | パーセント（例: `150%`）または小数（例: `1.5`）で入力 |

### ナビゲーション

| 操作 | 動作 |
|------|------|
| `PageDown` / `ArrowRight` | 次のページ |
| `PageUp` / `ArrowLeft` | 前のページ |
| ページ番号入力欄 | 指定ページへジャンプ |
| アウトラインサイドバーの項目 | ブックマークページへジャンプ |
| サムネイル | 対応するページへジャンプ |
| リンクをクリック | リンク先のページへジャンプ、または外部URLをブラウザで開く |
| `Ctrl+クリック`（macOS では `Cmd+クリック`） | その位置に対応する LaTeX ソースの行を開く（下記参照） |

### LaTeX ソースへのジャンプ（SyncTeX）

LaTeX で生成した PDF 上の位置を `Ctrl+クリック`（macOS では `Cmd+クリック`）すると、対応するソースファイルの行を開きます。
ソースは、そのファイルをすでに表示しているエディタグループか、PDF の隣に開きます。

- SyncTeX を有効にしてコンパイルしてください（例：`pdflatex -synctex=1`、`latexmk -pdf -synctex=1`）。`.synctex.gz` ファイルは PDF と同じフォルダに、同じ名前で置かれている必要があります。
- pdfLaTeX、XeLaTeX、LuaLaTeX、dvipdfmx を使う pLaTeX と upLaTeX に対応しています。pLaTeX と upLaTeX では、`-synctex=1` を dvipdfmx ではなく TeX エンジンに渡してください（例：`uplatex -synctex=1`）。
- TeX が記録したパスがワークスペース内にあれば、そのファイルを開きます。そうでなければ、PDF のフォルダと、そこからワークスペースフォルダまでの親フォルダから探します。コンテナや別のマシンでコンパイルした PDF でも、ソースが見つかります。
- SyncTeX のデータがない PDF では、リンクを `Ctrl+クリック` するとリンク先に移動します。
- Typst は SyncTeX のデータを出力しません。

### ソースの行を PDF で表示（SyncTeX）

LaTeX のソースファイルで右クリックして **Show Line in PDF (SyncTeX)** を選ぶか、コマンドパレットから **MuPDF Viewer: Show Line in PDF (SyncTeX)** を実行します。
開いている PDF が、カーソルのある行の組版位置までスクロールし、その位置を一時的に強調表示します。

- 対象の PDF を MuPDF Viewer で開いておく必要があります。また、その PDF の SyncTeX のデータにソースファイルが含まれている必要があります。該当する PDF が複数開いているときは、表示中のものを優先します。
- 空行では、すぐ上の本文の位置を表示します。コメントなど出力のない行では、上にある出力のある行のうち最も近い行の位置を表示します。
- このコマンドには既定のキーボードショートカットがありません。割り当てるには **Preferences: Open Keyboard Shortcuts (JSON)** を開き、たとえば次を追加します。

  ```json
  { "key": "ctrl+alt+j", "command": "pdfViewer.syncTexForward", "when": "editorTextFocus && editorLangId == latex" }
  ```

  LaTeX Workshop も使っている場合、`Ctrl+Alt+J`（macOS では `Cmd+Alt+J`）は LaTeX Workshop 自身の順方向検索に割り当てられています。別のキーを選ばなければ、上の設定が LaTeX Workshop の割り当てより優先されます。

### テキスト選択とコピー

- **クリックしてドラッグ** でテキストを選択。
- **ダブルクリック** で単語を選択。
- **Ctrl+C** で選択テキストをクリップボードにコピー。

### 検索

検索ボックスに入力するとドキュメント全体からテキストを検索します。
**Enter** / **Shift+Enter** または矢印ボタンでヒット間を移動できます。

### コンテキストメニュー

画像を右クリックすると PNG としてコピーできます。

### 回転

回転ボタンをクリックすると現在のページを 90° 時計回りに回転します。回転は PDF を再読み込みしても保持されます。

## 設定

| キー | 型 | デフォルト | 説明 |
|------|----|-----------|------|
| `pdfViewer.defaultZoom` | number | `1.0` | 初期ズーム倍率（1.0 = 100%）。0.1〜16 の範囲。 |
| `pdfViewer.renderResolution` | number | `96` | レンダリング解像度（DPI）。48〜384 の範囲。高いほど高品質だがメモリ使用量が増加する。制限モードではユーザー設定の値だけを使う。 |

## インストール

[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=skrtk98.mupdf-viewer) で **skrtk98** の **MuPDF Viewer** をインストールするか、次のコマンドを実行します。

```sh
code --install-extension skrtk98.mupdf-viewer
```

Open VSX を利用する環境では、[Open VSX Registry](https://open-vsx.org/extension/skrtk98/mupdf-viewer) からインストールできます。

PDF を開くと閲覧を開始できます。
別の拡張機能で開く場合は、エディタのタブを右クリックし、**エディターを開くアプリケーションの選択…**（Reopen Editor With…）から **MuPDF Viewer** を選択します。

VS Code 1.149 以降には、組み込みの **PDF Preview** があります。
PDF は引き続き MuPDF Viewer で開きますが、最初に PDF を開いたときに「There are multiple default editors available for the resource.」という通知が出ることがあります。
**Keep MuPDF Viewer** を選ぶか通知を閉じると、以後は表示されません。
特定のファイルだけ組み込みのプレビューで開くには、**エディターを開くアプリケーションの選択…** から **PDF Preview** を選択します。

ほかの PDF 拡張機能を入れたままでも常に MuPDF Viewer で開き、この通知も出さないようにするには、`settings.json` に次の設定を追加します。

```json
"workbench.editorAssociations": {
  "*.pdf": "pdfViewer.pdfEditor"
}
```

## ライセンス

[AGPL-3.0](LICENSE) で提供しています。
