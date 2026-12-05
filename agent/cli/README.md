# Linux シェル収集 CLI

## 単体バイナリ

Linux と Node.js 26 以降のビルド環境で `npm ci` と `npm run recall:build` を実行すると、`dist/` に単体実行ファイルを生成します。GitHub Actions の **Linux CLI build** からも x64・arm64 向けにビルドできます。

配布先は glibc 対応 Linux と Bash が必要です。Node.js と npm のインストールは不要です。取得したファイルに `chmod +x` し、たとえば `./rusty-recaller-linux-x64 login https://recall.example.com my_handle git` のように使います。以下のソース実行例にある `npm run recall --` は、配布先ではバイナリ名に置き換えます。

GUI のない Linux ホストで、既存アカウントの端末としてコマンド実行を記録できます。
SSH は対話端末を割り当てて接続してください。リポジトリ直下で Node.js 24、Bash、
npm を使います。

```sh
npm ci
npm run recall -- login https://recall.example.com my_handle git make
npm run recall -- run git status
npm run recall -- run make check
npm run recall -- sync
```

`login` のハンドル以降は実行を許可するコマンド名です。
ログイン時にアカウントのパスワード、Secret Key、専用の保管用パスフレーズを端末から入力します。
以後の `run` と `sync` では保管用パスフレーズで端末資格情報を開きます。

記録するのは `run` で明示的に実行した外部コマンドの名前・実行時刻・実行時間・終了コードです。
引数、環境変数、標準入出力は記録しません。コマンドの標準入出力は起動元の端末につながります。
`run` は暗号化したイベントをキューに追加し、`sync` はそのキューをアップロードします。
同期後は同じアカウントのデスクトップで、タイムラインの **Linux shell** を確認できます。

状態は `${XDG_STATE_HOME:-$HOME/.local/state}/rustyrecaller` に保存します。
端末トークンと履歴鍵は、ソルト付き scrypt で導出した鍵による AES-256-GCM で暗号化します。
コマンドの記録は履歴鍵で暗号化してから保存し、同期成功後にキューから取り除きます。
アカウントのパスワード、Secret Key、保管用パスフレーズは保存しません。

## SSH 接続をまたいで収集する（systemd）

バイナリを `~/.local/bin/rusty-recaller` に置き、同ディレクトリを PATH に追加します。
サービスファイルをユーザー設定へインストールします。最後の SSH 接続を閉じても
収集プロセスを維持するため、最初に linger を有効にします。

```sh
rusty-recaller install-service
loginctl enable-linger "$(id -un)"
```

下記のシェル設定は、ソケットの有無に関係なくフックを読み込むようにします。
Bash は bash-preexec を先に読み込んでください。

```sh
eval "$(rusty-recaller hooks zsh)" # .zshrc の場合
# .bashrc の場合は hooks bash
```

次回の対話シェルから、同じ Linux ユーザーの SSH 接続で収集を共有できます。
`activate` はサービスを起動して保管庫を開き、`lock` はサービスを停止します。
再起動後やサービス停止後は、次の `activate` までロック状態です。
解除時と以後約1分ごとに、サービスが暗号化済みイベントを自動で同期します。
失敗したイベントはキューに残り、次の周期で再試行します。`sync` で即時同期もできます。

```sh
rusty-recaller activate --all
rusty-recaller sync
rusty-recaller lock
```

許可リストで収集する場合は `--all` を省略します。
手動で設定した `XDG_STATE_HOME` を使う場合は、ユーザーサービスにも同じ値を設定してください。
解除時は `rusty-recaller uninstall-service` でユーザーサービスを停止・削除し、シェルの読み込み行を削除します。
保管庫、イベントキュー、linger の設定は保持されます。

## Bash / zsh の対話セッションで自動収集する

バイナリを `rusty-recaller` という名前で PATH に置きます。Bash 5 以上では
[bash-preexec](https://github.com/rcaloras/bash-preexec) をセットアップし、`~/.bashrc` の
bash-preexec 読み込み行より後ろに以下を追加します。

```bash
if [ -n "$RUSTY_RECALLER_SOCKET" ]; then
  eval "$(rusty-recaller hooks bash)"
fi
```

zsh では `~/.zshrc` に以下を追加します。

```zsh
if [ -n "$RUSTY_RECALLER_SOCKET" ]; then
  eval "$(rusty-recaller hooks zsh)"
fi
```

```sh
rusty-recaller login https://recall.example.com my_handle
rusty-recaller session bash --all
git status
rusty-recaller sync
exit
```

既存のログインはそのまま使えます。シェルが zsh なら `session zsh --all` を使います。
`--all` を省略するとログイン時に指定した許可リストに従います。
許可リスト外のコマンドもシェルが通常どおり実行します。
`--all` でも記録対象は安全に判別できる単純な対話コマンドに限ります。
パイプ、リダイレクト、複合構文、引用符を含む行やバックグラウンドジョブはスキップします。
エイリアスを実行した場合は入力した名前を使います。

保管用パスフレーズの入力は `session` の開始時に一度だけです。
セッション内の `sync` も追加の入力なしで実行でき、終了すると再度入力が必要になります。
シェルから収集プロセスに渡すのはコマンド名、時刻、終了コードだけです。

### 解除とアンインストール

1. 送信したいキューがあれば `rusty-recaller sync` を実行し、`exit` で収集セッションを終了します。
2. `~/.bashrc` または `~/.zshrc` に追加した条件ブロックを削除します。bash-preexec をこの機能のためだけに導入した場合は、その読み込み行も削除できます。
3. バイナリを PATH から外します。端末の登録も解除する場合は、デスクトップの端末管理から Linux 端末を失効させます。
4. 保存データが不要なら、状態ディレクトリの `shell-session` と `shell-queue` を削除します。未送信イベントも消えます。
