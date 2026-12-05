# Windows MVP の確認

Rust、Node.js 24、Git、Tauri 2 の Windows 前提ツール（MSVC と WebView2）を用意します。リポジトリのルートで以下を実行すると、Tauri が同じターゲット向けの収集エージェントをビルドして同梱します。

```powershell
npm ci
npm run build -w extensions/vscode
npm run tauri -w desktop-app -- dev
npm run tauri -w desktop-app -- build
```

VS Code で開発用拡張を起動する場合は `code --extensionDevelopmentPath="$PWD/extensions/vscode"` を使います。収集対象の信頼済みワークスペースを開き、コマンドパレットで `RustyRecaller: Enable File and Git Tracking for This Workspace` を実行します。

## 2台での受け入れ確認

1. 同じ HTTPS 同期サーバーに接続し、端末 A でアカウントと Secret Key を作成する。端末 B は同じハンドル、パスワード、Secret Key でログインする。
2. A でウィンドウタイトルのモードを選び、収集を開始する。Git は収集を許可した VS Code のローカルワークスペースから自動検出する。アプリ切替、同じウィンドウのタイトル変更、VS Code のファイル切替、Git のブランチ切替とコミットを発生させる。画面ロック、AFK、トレイからの一時停止で利用区間が閉じることも確認する。
3. A を一度オフラインにしてイベントを記録し、再接続後に B で同期する。B で履歴を検索し、対象件数を確認する。一括削除して両端末の対象件数が減ることを確認する。
4. B で要約の期間を選び、プレビューから項目を外して送信する。要約結果に参照イベント件数が表示されることを確認する。
5. A で未同期の記録を作ってログアウトし、注意表示を確認する。完了後は `%LOCALAPPDATA%\dev.rustyrecaller.desktop\session` 配下に履歴 DB と関連ファイルが残らず、Windows 資格情報マネージャーの RustyRecaller セッションも消えていることを確認する。再ログイン後にサーバーに残る履歴を再取得する。
6. ウィンドウを閉じてもトレイから再表示でき、トレイの完全終了で収集エージェントが終了することを確認する。自動起動を有効にして Windows に再ログインし、アプリが起動することを確認する。

## GitHub Actions で Windows インストーラーを作る

リポジトリの Actions で `Windows MVP build` を手動実行できます。Windows x64 の NSIS インストーラーを作り、インストーラー内に収集エージェントが入っていることを確認した上で `rustyrecaller-windows-x64` アーティファクトを出力します。2台での操作確認は上記の手順を使用します。
