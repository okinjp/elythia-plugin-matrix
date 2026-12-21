# elythia-plugin-matrix

[Elythia](https://github.com/Elythia-Network/elythia)のサーバープラグイン。Elythiaの画面の中に、[Matrix](https://matrix.org/)のクライアントを足す。利用者は、自分が使っているMatrixのhomeserverにログインして、Elythiaの画面からMatrixのチャットを使える。

設計はElythia-Network/elythia#4476。段階は次のとおり。

| 段階 | 内容 | 状態 |
|---|---|---|
| (1) #4478 | ログイン、ルームの一覧、暗号化していないルームの読み書き | 対応済み |
| (2) #4479 | E2EE(暗号化したルーム、回復鍵、端末の検証) | 対応済み |
| (3) #4480 | MatrixRTCとLiveKitでの通話 | 音声(#4488)、暗号化したルームではメディアも暗号化(#4489)、タブを閉じたときの退出(#4490)、画面を離れても続く通話(#4494)、カメラと画面の共有、DMの呼び出し(#4492)。Element Callとの実機での確認(#4491)が残り |

## 必要なもの

- Elythia(プラグインがブラウザの制限の緩和を宣言する仕組み #4477 と、プラグインのfrontendのnpmの依存 #4481、その7日の例外 #4486 を含む版)
- frontendをビルドする環境から、npmのレジストリへ繋がること(このプラグインの依存を入れるため)

## 導入

Elythiaはプラグインをビルド時に組み込む。`plugins/`に置いてビルドし直す。

```bash
# Elythiaのリポジトリのルートで
git clone https://github.com/Elythia-Network/elythia-plugin-matrix plugins/matrix
make build
# frontendもビルドし直して、Elythiaを再起動する
```

ナビゲーションの「もっと」に「Matrix」が出る(`/plugin/matrix`)。

### 設定

`.config/default.yml`の`plugins.matrix`に書く。どれも省略できる。

```yaml
plugins:
  matrix:
    enabled: true
    # 利用者に勧めるhomeserver。ログインの画面の欄に入れておき、ログインの方法も探して出す
    defaultHomeserver: matrix.example
```

- `defaultHomeserver`: サーバー名(`matrix.example`。ポート付き、IPアドレスも可。国際化ドメインはpunycodeで書く)か、httpsのURL(`https://matrix.example`)。利用者は別のhomeserverに書き換えられる。勧めたhomeserverが応答しなくても、エラーは出さない。形が正しくなければ、APIを受けるElythiaのプロセスの起動が止まる

勧めるhomeserverは、コントロールパネルの「Matrix」(`/admin/plugin/matrix`)からも変えられる(elythia-plugin-matrix#14)。保存した値はプラグインのDBに置き、再起動しなくても、次に開いたログインの画面から使われる。保存した値は設定ファイルの値より優先し、空で保存すると何も勧めない。一度保存すると、その後に設定ファイルの値を書き換えても効かない(設定ファイルの値と同じ値で保存したときも)。「設定ファイルの値に戻す」で、保存した値を消せる。変えられるのは管理者だけ(画面はモデレーターにも見えるが、保存はできない)。

## 使い方

1. 「Matrix」を開き、使っているhomeserverのアドレス(`matrix.org`など。`@alice:matrix.org`のようなIDでもよい)を入れる。運営者が`defaultHomeserver`を書いていれば、それが入った状態で開く
2. homeserverが持つログインの方法が出る。どれか1つを選ぶ
   - OAuth 2.0(MAS など): そのhomeserverのログインの画面へ移る
   - パスワード: ユーザー名とパスワードを入れる。OAuthと両方を持つhomeserverでは、両方が出る
   - 旧来のSSO(`m.login.sso`): homeserverのログインの画面へ移り、戻ってきたトークンでログインする。homeserverがIdPを挙げていれば、IdPごとにボタンが出る(20個まで)。OAuthを持つhomeserverでは出さない(行き先がOAuthと同じ画面になるため)。戻ってきたときは、このブラウザで10分以内に始めたログインかを確かめる
     - homeserverは、1回だけ使えるトークンを戻り先のURLのqueryに付けて返す(Matrixの仕様)。そのため、このトークンはElythiaのサーバー(とその前段のリバースプロキシ)のアクセスログを通る。トークンはすぐ使われるが、途中で失敗したときは、homeserverが決めた期限まで有効なまま残る
3. ルームの一覧から選んで、読み書きする
   - 一覧の各ルームには、最後のメッセージの断片と時刻が出る (暗号化されたメッセージは断片を出さない)。未読のあるルームは、名前が太字になり時刻が色付きになる
   - タイムラインは日付ごとに区切り、同じ人の連続した発言は送信者と時刻をまとめて出す。履歴を読んでいる途中で新しい発言が来ても、一番下まで引き戻されない (一番下付近にいるときだけ追随する)。「前を読む」で遡っても、読んでいた位置は保たれる

### 暗号化したルーム(E2EE)

暗号化したルーム(ElementのDMは既定で暗号化されている)も読み書きできる。ルームの一覧の上に、このブラウザの暗号化の状態が出る。

- **初めて暗号化を使うアカウント**: 「暗号化の準備をする」を押す。回復鍵が出るので、保存する。回復鍵は、別のブラウザや端末で過去のメッセージを読むときに使う。**なくすと、過去のメッセージは読めなくなる**
- **既にElementなどで暗号化を使っているアカウント**: このブラウザを検証する。方法は2つある
  - 回復鍵(Elementのセキュリティフレーズでもよい)を入れる
  - 「別の端末で検証する」を押し、別の端末で依頼を受け入れて、両方に出る絵文字を見比べる。相手の端末がQRコードを読み取れるなら、QRコードでもよい
- 検証すると、鍵のバックアップから過去のメッセージの鍵を取り出す

できないこと:

- **QRコードを読み取ること。** カメラが要るが、Elythiaはプラグインにカメラを許していない。こちらはQRコードを出すだけで、相手に読み取ってもらう
- 回復鍵をなくしたときの、暗号化のリセット。Elementで行う
- 他の利用者の検証。自分の端末の検証だけに対応する(相手から求められた検証には応じられる)

### 通話

ルームの画面の上に、通話の欄が出る。「通話を始める」(ほかの人が通話していれば「通話に参加する」)を押すと、マイクを使って通話に入る。カメラと画面の共有は、通話に入ってから通話の画面で始める。

- 通話は、Element Callと同じMatrixRTCの方式で、利用者のhomeserverが広告するLiveKitのSFUを通す(`/_matrix/client/v1/rtc/transports`)。このエンドポイントが使えない(無い、または使えるSFUを返さない)homeserverでは、サーバー名(ポートを除く)の`.well-known/matrix/client`にある`org.matrix.msc4143.rtc_foci`を見る(matrix.orgはこちらだけで広告している)。どちらにも無ければ、通話できないと出る
- SFUのトークンは、新しい形式のtransport(SFUの`url`)なら自分のhomeserverから取る。旧形式のtransport(lk-jwt-serviceの`livekit_service_url`)なら、OpenIDのトークンを渡して、そのserviceから取る(Elythia-Network/elythia#4491)。旧形式では、声を送る接続は`/sfu/get`で取り、SFU上の名前は`ユーザーID:端末ID`になる(古いクライアントはこの名前で参加者を見分ける)。受け取るだけの接続は`/get_token`で取る。Element Callと同じ
- **参加者ごとにSFUが違ってよい。** 自分の声は自分のSFUへ送り、ほかの参加者の声は、その人の参加の印に書かれたSFUに受け取るだけの接続を作って聞く(Element Callと同じ)。別のhomeserverの利用者と話すため。同じLiveKitのルームに行き着く参加者は1つの接続にまとめ(トークンの中身で見分ける)、使われなくなった接続は切る。つなげなかったSFUには、10秒から5分まで間を伸ばしながらつなぎ直す。自分のhomeserverが`/rtc/livekit/get_token`に対応していなければ、新しい形式(`url`)だけのSFUを使う参加者の声は聞けない(Element Callと同じ)
- **ほかの参加者の旧形式のSFUへは、その人のhomeserverが`.well-known`で広告しているJWT serviceにだけ、OpenIDのトークンを渡す。** 参加の印は参加者が自由に書けるので、書かれた先へそのまま渡さない(Element Callより厳しい)。`.well-known`に`rtc_foci`が無い(404を含む)homeserverの利用者は、クライアントの既定のserviceを使っているとみなし、そのまま渡す。ただし自分と同じhomeserverの利用者なら、homeserverがtransportsのエンドポイントで広告しているserviceも合わせて見る(エンドポイントで広告しているなら、広告が無いとはみなさない。ほかのhomeserverのエンドポイントは認証が要るので読めない)。`.well-known`を読めなかったとき(CORSのヘッダーの無い応答を含む)は渡さず、つなぎ直すときに読み直す。広告と違うserviceを使っている参加者の声は聞けない
- **暗号化したルームでは、通話の音声も参加者ごとの鍵で暗号化する**(Elythia-Network/elythia#4489)。鍵は暗号化したto-deviceのメッセージで配り、参加者が退出すると作り直す(参加のときは、今の鍵が作られてから10秒たっていれば作り直す。SDKの既定)。自分の音声は暗号化してSFUへ送る。暗号化した通話に暗号化していない音声で入ってきた相手の声は、再生しない。暗号化していないルームでは、メディアも暗号化しない。Element CallとElement Xと同じ決め方(ルームが暗号化されているかで決める)。通話の欄に、暗号化しているかが出る
- 暗号化したルームの通話には、WebRTCのメディアを途中で変換する機能(Insertable StreamsかRTCRtpScriptTransform)に対応したブラウザが要る。対応していなければ、通話できないと出る
- Element CallとElement Xの利用者と話せるかは、まだ実機で確かめていない(Elythia-Network/elythia#4491)
- **カメラと画面の共有**(Elythia-Network/elythia#4492)。通話の画面の「カメラを使う」「画面を共有する」で送る。カメラはブラウザの既定のものを使う(選ぶ欄はまだ無い)。画面の共有では、画面の音は送らない。カメラの映像は参加者の枠に、共有された画面は参加者の一覧の上の大きな枠に出る。暗号化したルームでは、映像も音声と同じ鍵で暗号化し、暗号化していない映像は出さない。画面の共有に対応していないブラウザ(スマートフォンのブラウザの多く)では、ボタンを出さない
- **DMで通話を始めると、相手を呼び出す**(Elythia-Network/elythia#4492)。DMかどうかは、自分の`m.direct`で決める。誰も通話していないときに始めた人だけが呼び出す(`org.matrix.msc4075.rtc.notification`、Element Callと同じ形)。グループのルームでは呼び出さない
- **届いた呼び出しは、Matrixの画面を開いている間だけ出る。** 同期がその間(と通話している間)しか動かないため。開いていない間に届いた呼び出しも、期限内に開けば出る。着信音は鳴らさない。「応答する」で通話に入り、「拒否する」で相手に拒否を送る(`org.matrix.msc4310.rtc.decline`)。呼び出しは、期限(呼び出しに書かれた時間、長くても2分)が過ぎたとき、呼んだ人が通話を抜けたとき、ほかの端末で応答・拒否したときにも消える。出すのはDMの呼び出しだけ
- 拒否されたとき、呼んだ人がひとりで通話にいれば、通話を終えて拒否されたことを出す。ほかに参加者がいれば、出すだけにする
- **届いた呼び出しは、SDKの検証(`parseCallNotificationContent`)を使わずに確かめる。** SDKの検証は、ルームに`org.matrix.msc4143.rtc.slot`の状態イベントがあることを求めるが、今の通話の方式(Element Callの既定と同じ`call.member`の状態イベント)では誰も作らないので、すべての呼び出しが無効になるため。MSC4075の規則のうち、形式・宛先(自分の名前か、`@room`を送れる人からのルーム全体への呼び出し)・期限・自分が参加済みか・呼び出しの後に自分が通話に入ったり抜けたりしたか(応答して抜けた後に鳴り直さない)・拒否済みかは同じように見る。slotは、イベントがあって閉じていれば断り、無ければ、呼んだ人が通話にいるかで代える
- **ルームやMatrixの画面を離れても、通話は続く**(Elythia-Network/elythia#4494)。Elythiaのどの画面にも、上部の帯(本体の`app:banner`)に通話中であることが出て、そこからMatrixの画面へ戻ったり、通話から抜けたりできる。Matrixの画面へ戻ると、通話しているルームが開く。通話できるのは、タブごとに1つのルームだけ
- **タブを閉じると、通話から抜ける。** 閉じるとき(`pagehide`)に、予約した退出をすぐに送らせる。ページが閉じても送られるよう、`keepalive`のfetchで送る。LiveKitの、ページを離れるときの自動の切断は止め、退出を送らせてからSFUから抜ける。アクセストークンが切れた直後だと退出が断られ、予約どおり18秒で抜ける
- **退出を送れずに落ちたとき(回線が切れた、ブラウザが落ちた)も、18秒以内に通話から抜ける**(Elythia-Network/elythia#4490)。SDKは参加するときに、homeserverへ退出を予約し(delayed events、MSC4140)、通話の間は予約を延ばし続ける。延ばすのが止まると、homeserverが退出を送る。時間はElement Callと同じ「18秒で発火、4秒ごとに延ばす」にした。SDKの既定(8秒・5秒)では、延ばすのに1回失敗するだけで、ほかの人から退出したように見えるため
- SFUへの委任(`delegate_delayed_leave`)は使わない。委任は、予約が1時間以上でないと受け付けられず、委任が働かないと参加の印がその間残るため
- homeserverとつながらず、予約を18秒延ばせなかったときは、ほかの人からは退出したように見えることを、通話の欄に出す。すぐにつながり直せば、参加し直す。つながらないまま数十秒たつと、通話を終えることがある
- 退出を予約できないhomeserver(遅延イベントを宣言していない、または無効にしている)では、落ちたときに、参加の印が期限(数時間)まで残る。通話の欄に、そのことを出す
- 通話の部品(`livekit-client`)は、通話に入るときに初めて読み込む
- **マイクの音は、RNNoise(`@sapphi-red/web-noise-suppressor`)でノイズ除去してから送る**(Elythia-Network/elythia#4496)。自分の端末で、暗号化する前にかけるので、相手のクライアントや暗号化には影響しない。RNNoiseを使うときは、ブラウザ標準のノイズ除去(`noiseSuppression`と、それより優先される`voiceIsolation`)を切ってマイクを開く(二重にかけると声が崩れる)。エコー除去と音量の自動調整は残す。通話の欄の「マイクのノイズ除去(RNNoise)」で切り替えられる(既定はオン、端末ごとに覚える。通話の途中でも切り替えられ、そのときはマイクを開き直す)。AudioWorkletかWebAssemblyが使えないブラウザや、読み込めなかったとき、通話の途中で処理がエラーを出したときは、ブラウザ標準のノイズ除去に戻し、通話の欄にそのことを出す(ライブラリは、AudioWorkletの中でのWebAssemblyの初期化の失敗を知らせないので、この場合は無音になる。WebAssemblyの中身は、渡す前に確かめている)。LiveKitの公式のノイズ除去(Krisp)は、LiveKit Cloud専用なので使えない

## ブラウザの制限の緩和

このプラグインは、Elythiaの画面のCSPとPermissions-Policyを緩める(Elythia-Network/elythia#4477)。有効にしている間は、管理画面のプラグインの一覧と起動のログに出る。

| 緩めるもの | 理由 |
|---|---|
| `connect-src https:` | 利用者が選ぶhomeserverと、そのhomeserverが広告する通話のSFUへ繋ぐ。どちらも前もって分からない |
| `script-src 'wasm-unsafe-eval'` | E2EEの暗号の処理(`matrix-sdk-crypto-wasm`)と、通話のノイズ除去(RNNoise)がWebAssemblyで動く |
| `microphone=(self)` | 通話の音声 |

カメラと画面の共有(`camera`と`display-capture`)は、Elythiaがもともと許しているので、緩める宣言をしない。

**インスタンス全体の守りが弱まる。** Elythiaの画面でXSSが起きたとき、`connect-src https:`は読み取ったデータを任意の宛先へ送れるようにする。Matrixを使わないなら、このプラグインを入れない。

## 保存するもの

- **Matrixのアクセストークンは、Elythiaのoriginのブラウザ(localStorage)に保存する。** Elythiaのサーバーには送らない。**ElythiaでXSSが起きると、Matrixのアカウントまで漏れる。** 共用の端末では、使い終わったらログアウトする
- 同期したルームとメッセージは、ブラウザのIndexedDBに保存する。ログアウトすると消す
- **E2EEの鍵(この端末の鍵と、受け取ったルームの鍵)も、ブラウザのIndexedDBに保存する。** 保存の暗号化はしていない。アクセストークンと同じく、ElythiaでXSSが起きると読まれうる。ログアウトすると消す
- 回復鍵は保存しない。入れてもらったときに使うだけ

## 重さ

- 起動のときに全員が読み込むのは、ページの登録とナビの項目だけ。Matrixのライブラリと画面は、Matrixの画面を開いたときに初めて読み込む
- E2EEの暗号の処理(WebAssembly、約4.9MB、brotliで約1.4MB。`crypto-wasm` 19.3.1で測った)は、Matrixの画面を開くたびに読み込む。ブラウザのキャッシュに入るので、ダウンロードするのは初回だけ。**暗号は毎回始める。** 鍵を登録した端末が暗号なしで同期すると、サーバーに届いていたルームの鍵が受け取り済みになって消え、そのメッセージは後から読めなくなるため
- RNNoiseは、通話でノイズ除去をかけるときに初めて読み込む。WebAssemblyが約150KB(SIMDに対応したブラウザでは`rnnoise_simd.wasm`の157,234バイト、それ以外は`rnnoise.wasm`の152,656バイトのどちらか一方。0.4.2で数えた)と、AudioWorkletの処理(約64KB)。通話しない人の読み込みは増えない
- RNNoiseの処理は、音声の処理のスレッド(AudioWorklet)で、48kHzの音を10ミリ秒ずつ処理する。画面の処理(メインスレッド)は止めない。どのくらいCPUを使うかは、まだ測っていない
- 同期は、Matrixの画面を開いている間と、通話している間だけ行う。通話していなければ、画面を離れると止まる
- 同時に動くクライアントは1つのタブだけ(Web Locks)。ほかのタブで開いていると、その旨を出す

## 依存

`frontend/package.json`と`frontend/pnpm-lock.yaml`で固定している。Elythiaのfrontendのビルドが、公開から7日たった版だけを入れる。依存を上げるときは、同じ規則でlockfileを作る。

```bash
cd frontend
pnpm install --lockfile-only --ignore-scripts --ignore-workspace --config.minimum-release-age=10080
```

**`matrix-js-sdk`と`livekit-client`を上げるときは、e2e(`e2e/run.sh`)を流す。** 通話(MatrixRTC)のAPIは実験的で、版が上がると壊れやすい。e2eは、通話の参加と退出、メディアの暗号化、旧形式のtransport、参加者ごとに違うSFU、映像と画面の共有、DMの呼び出しを確かめる。Element Callの利用者と話せるかは、e2eでは確かめられないので、上げたら実機でも確かめる。

7日たっていない版は、Elythiaの`frontend/plugin-deps.yaml`に例外として書かれていれば入る(Elythia-Network/elythia#4486)。その版でlockfileを作るときは、同じ版だけを例外にする。

```bash
pnpm_config_minimum_release_age_exclude='["<名前>@<版>"]' pnpm install --lockfile-only --ignore-scripts --ignore-workspace --config.minimum-release-age=10080
```

## ライセンス

AGPL-3.0-only。依存の`matrix-js-sdk`(と、それが使う`@matrix-org/matrix-sdk-crypto-wasm`)はApache-2.0。
