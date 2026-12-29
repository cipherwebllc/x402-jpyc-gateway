# x402 JPYC Gateway

**既存の API を 1 行も変更せずに、JPYC の「1 支払い = 1 リクエスト」API にするゲートウェイ**です。AWS WAF や Cloudflare が示した「インフラ側で x402 化する」アプローチの日本円 (JPYC) 版 — アプリの前段にこのプロキシを置くだけで、AI エージェントが [OpenPay AI ストア](https://open-pay.jp/discovery)経由であなたの API に都度課金できるようになります。

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fcipherwebllc%2Fx402-jpyc-gateway&env=MY_RESOURCE_URL,MY_RESOURCE_ID,EXPECTED_RECIPIENT,ADAPTER,UPSTREAM_URL,COO_CANISTER_ID,IC_IDENTITY_SEED&envDescription=MY_RESOURCE_URL%2C%20MY_RESOURCE_ID%20and%20EXPECTED_RECIPIENT%20are%20required.%20For%20a%20first%20deployment%2C%20follow%20the%20README%20placeholder%20setup.%20EXPECTED_USDC_RECIPIENT%20is%20optional%20and%20enables%20USDC.&project-name=x402-jpyc-gateway&repository-name=x402-jpyc-gateway)

アダプタ式で、同梱は 2 種:

- `http` — **任意の JSON API** に中継 (コード変更ゼロの課金化)
- `coo-icp` (既定) — Internet Computer の coo-icp canister (0.7.0 以降の `send_message`) に中継。[動作確認済み](https://open-pay.jp/discovery)

決済の実体 (署名検証・オンチェーン決済・手数料分割) は OpenPay のファシリテーターが行い、このゲートウェイは決済用の秘密鍵も資金も持ちません (coo-icp の呼び出しにだけ、秘密の seed から作る identity を使います)。守れることと守れないことは、下の「守れること・守れないこと」の節にまとめています。

## 5 分クイックスタート — 既存 API を課金化する (`http` アダプタ)

1. 上の **Deploy with Vercel** を押し、`ADAPTER=http`・`UPSTREAM_URL=<あなたの JSON API>` を設定します。初回で URL と出品 ID が未確定なら、仮の値として `MY_RESOURCE_URL=https://placeholder.invalid/api/consult`・`MY_RESOURCE_ID=pending-listing`・`EXPECTED_RECIPIENT=pending-wallet` を入力してデプロイします。**この段階は設定エラーになるのが正常で、API (`/api/consult`・`/openapi.json`) は 500 になります** (Vercel では、事前に作られた `/` のページだけは表示されることがあります)。上流の API が公開のままだと、ゲートウェイを通らずに直接ただで呼ばれます (下の「守れること・守れないこと」)。
2. Vercel に表示された実際のデプロイ先 URL に `/api/consult` を付け、[open-pay.jp/discovery](https://open-pay.jp/discovery) で自分の出品として URL と価格 (JPYC 整数) を登録します。OpenPay の掲載プローブはこの段階の 500 を判定不能として扱うため、出品 ID を取得できます。
3. Vercel の Environment Variables で `MY_RESOURCE_URL=<登録した実 URL>`・`MY_RESOURCE_ID=<自分の出品 ID>`・`EXPECTED_RECIPIENT=<自分の JPYC 受取ウォレット>` に置き換え、再デプロイします。USDC も販売する場合だけ `EXPECTED_USDC_RECIPIENT` を設定します。

カスタムドメイン、または重複しないプロジェクト名で URL を先に確定できる場合は、OpenPay への掲載を先に済ませ、実際の ID・受取先を使って初回からデプロイできます。

以上で、AI エージェント (Claude + [openpay-x402-mcp](https://www.npmjs.com/package/openpay-x402-mcp)、または [openpay-x402-sdk](https://www.npmjs.com/package/openpay-x402-sdk)) から JPYC で購入可能になります。売上は登録したウォレットに満額直接着金します (手数料は買い手上乗せ)。

---

価格と手数料は OpenPay のカタログにある `accepts` を使います。出品 ID と受取先は自分の設定で固定し、取得した掲載情報を照合します。同じ URL の別出品を採用することはありません。受取先の設定値を discovery 応答から自動設定しないでください。

## セットアップ

Node.js は 20 系なら 20.19 以降、22 系なら 22.13 以降、または 24 以降を使用します (21・23 系は不可)。本番 (Vercel) と同じ 24 系を推奨します。

```sh
npm install
cp .env.example .env.local
# 起動前に .env.local の出品 ID・JPYC 受取先・URL・アダプタ設定を入力 (USDC は任意)
npm run dev
```

環境変数はローカルでは `.env.local`、Vercel では Project Settings の Environment Variables に設定します。

| 変数 | 必須 | 内容 |
| --- | --- | --- |
| `MY_RESOURCE_URL` | はい | OpenPay に登録するクエリなしの完全な API URL。例: `https://example.vercel.app/api/consult` |
| `MY_RESOURCE_ID` | はい | 自分の OpenPay 出品一覧に表示される ID。前後の空白は不可。`GET /api/discovery/<ID>` で取得し、URL 検索には戻りません |
| `EXPECTED_RECIPIENT` | はい | 自分で管理する JPYC 受取ウォレット (`0x` + 40 桁の hex)。`accepts[].extra.openpay.merchant` と照合します。`payTo` の forwarder アドレスではありません |
| `EXPECTED_USDC_RECIPIENT` | いいえ | 未設定・空なら JPYC のみ。設定する場合は OpenPay 側 USDC 面に登録した自分の受取ウォレット (`0x` + 40 桁の hex) と一致させます |
| `ADAPTER` | いいえ | `coo-icp`（既定）または `http` |
| `COO_CANISTER_ID` | `coo-icp` 時 | coo-icp の canister ID |
| `IC_HOST` | いいえ | IC エンドポイント。既定は `https://icp-api.io` |
| `IC_IDENTITY_SEED` | `coo-icp` 時 | ランダムな秘密値。ここから canister を呼ぶ identity (Ed25519) を 1,024 個、決定的に作ります。coo-icp は匿名の呼び出しを受け付けないので、未設定だと支払いの有無によらず `500 accepts_unavailable` を返し、決済条件を見せません。値を知る人はゲートウェイの会話を読めるので、公開しないこと |
| `UPSTREAM_URL` | `http` 時 | JSON を返す上流 API URL |

必須設定の欠落、出品 ID の前後の空白、不正な受取アドレスは、起動時に `OpenPay seller gate: ...` でまとめて報告します。受取先にゼロアドレスや既知の burn アドレス (`0x000000000000000000000000000000000000dEaD`、`0xdead000000000000000000000000000000000000`) は指定できません。設定エラー中は API (`/api/consult`・`/openapi.json`) を利用できません。

本番が main の変更を自動デプロイする場合は、**merge 前に** `MY_RESOURCE_ID` と `EXPECTED_RECIPIENT` が実際の自分の出品・ウォレットの値になっていることを確認してください。既存の USDC 販売を維持する場合は `EXPECTED_USDC_RECIPIENT` も先に設定します。未設定なら更新後は JPYC のみになります。

受取先を変更するときは、OpenPay 側の登録と対応する `EXPECTED_RECIPIENT` / `EXPECTED_USDC_RECIPIENT` を揃えて更新し、再デプロイしてください。切替途中は pin 不一致による 500 を想定してください。

`http` アダプタは `UPSTREAM_URL` に `q` クエリを付けて GET し、その JSON を返します (通信と JSON の読み取りは 30 秒で打ち切り、未課金の `502 upstream_error` にします)。上流の失敗と扱うのは、2xx 以外・JSON でない・時間切れ・通信の失敗だけです。上流が 200 で返したエラーの本文 (`{"error": ...}` など) は、回答として請求されます。coo-icp は `send_message` の回答を `{ "answer": "..." }` として返します。

coo-icp は 0.7.0 で `chat` を削除しました。このゲートウェイは 0.7.0 以降の canister だけに対応します (それより前の canister には使えません)。

coo-icp canister は caller (principal) ごとに会話を 1 つ持ち、LLM のコンテキストに使います。ゲートウェイは「1 支払い = 独立した 1 問 1 答」のために次のようにします。

- 毎回 `clear_conversation` で会話を空にし、返ってきた revision の続きとしてだけ `send_message` を送ります。
- `IC_IDENTITY_SEED` から作った 1,024 個の identity のうち、空いている 1 つを 1 リクエストが占有します。同時のリクエストは別々の会話になります。1 つのインスタンスが同時に回答を待つのは 8 件までで、9 件目からは順番を待ちます。待てるのは 32 件までで、それを超えたリクエストは待たずに `502 upstream_error` (未課金) になります。
- 回答を受け取ったら、すぐに `clear_conversation` をもう一度呼び、質問と回答を会話から消します。買い手への応答は、これを待ちません。15 秒たつと打ち切りを始め、消せなかったときはログに `coo-icp conversation not cleared` と残します (購入の結果は変わりません)。
- 1 リクエストは、順番を待つ時間も含めて 120 秒たつと打ち切りを始めます。通信の中断が終わるまでに、さらに 30 秒ほどかかることがあります (そのときは 125 秒で先に応答を返します)。打ち切ったリクエストは `502 upstream_error` (未課金) になります。質問を送ったあとなら、回答のあとと同じように会話を消します。canister の生成は止まりませんが、消したあとでは、その回答は会話に保存されません。消せなければ、質問と回答が保存されることがあります。
- 結果の分からない呼び出しがあった identity は、通信が終わってから 11 分間、そのインスタンスでは使いません (送った要求が、あとから canister に届いて動くことがあるため)。順番が来たときに使える identity が 1 つもなければ、`502 upstream_error` (未課金) になります。
- 複数のインスタンスが同じ identity を同時に使った場合は、canister が片方または両方を `Busy`・`Conflict`・`Cleared` で断ります (例: A の生成中に B が clear すると A は `Cleared` になり、B の `send_message` も A がまだ動いているので `Busy` になります)。断られたリクエストは `502 upstream_error` (未課金) になり、他の買い手の質問が文脈に混ざることはありません。
- 消せなかった質問と回答は、同じ identity が次に使われて `clear_conversation` が成功するまで、canister の会話に残ります。identity が多いので、次に使われるのがずっと先になることもあります。`IC_IDENTITY_SEED` を替えると、前の seed の消し残りは、前の seed を使わないと消せません。会話を読めるのは `IC_IDENTITY_SEED` を持つ人と canister の管理者です。canister の中では暗号化されていないので、canister が動く subnet のノードの運営者も読めます。clear が消すのは動作中の会話だけです。canister がアップグレード時に書いた保存データやスナップショットには、消したあとも写しが残ることがあり、管理者はそれを読めます (coo-icp の README の Known gaps)。
- canister の上限のうち、質問の長さ (UTF-8 で 4,000 バイトまで) はゲートウェイが verify の前に確かめ、超えたら `400 q_too_long` (未課金) です。同時 20 件・モデル呼び出しは 1 分に 60 回の上限を超えた場合は `502 upstream_error` (未課金) です。

## Vercel へのデプロイ

1. このリポジトリを Git プロバイダーへ push し、Vercel で Import します。
2. URL が未確定なら、クイックスタートの仮設定で一度デプロイし、実 URL を使って OpenPay に掲載します。URL が先に確定している場合は掲載から始められます。
3. 自分の出品 ID と受取先を使って上表の環境変数を Production（必要なら Preview も）に登録し、Vercel の既定の Next.js ビルド設定で再デプロイします。`MY_RESOURCE_URL` は最終的な Production URL と完全一致させます。
4. 必須設定が揃っていても、出品が見つからない・非公開・掲載情報が不一致・OpenPay が一時停止中の場合は `500 {"error":"accepts_unavailable"}` を返し、402 や支払い処理を行いません。サーバーログは 404 を `OpenPay listing not found or not public (HTTP 404)`、5xx を `OpenPay temporarily unavailable (HTTP <status>)` と区別します。設定不足は起動時のエラーです。アダプタの設定 (`ADAPTER` が不明・`COO_CANISTER_ID` / `IC_IDENTITY_SEED` / `UPSTREAM_URL` がない・`UPSTREAM_URL` や `IC_HOST` が http(s) の絶対 URL でない) が足りないときも、402 を見せずに `500 accepts_unavailable` を返し、理由 (`COO_CANISTER_ID is not set` など) をログに残します (払えない売り物に署名させないため)。

## OpenPay への掲載

仮設定での初回デプロイ、またはカスタムドメイン・重複しないプロジェクト名で実 URL を確定し、[open-pay.jp/discovery](https://open-pay.jp/discovery) で SIWE 接続して次を登録します。

1. URL に `MY_RESOURCE_URL` と完全に同じ値を入力します。
2. 価格は JPYC の整数で指定し、説明には英語で `1 question per payment, returns {answer}` のようなエージェントが解釈しやすい内容を記載します。
3. カテゴリは `api`、Docs URL と利用条件を設定します。
4. 正当性表明を行って登録します。
5. 自分の出品一覧から ID を `MY_RESOURCE_ID` に設定し、自分で管理する JPYC 受取先を `EXPECTED_RECIPIENT` に設定して再デプロイします。USDC を販売する場合は、OpenPay 側 USDC 面に登録した受取先を `EXPECTED_USDC_RECIPIENT` にも設定します。

掲載・設定・デプロイ後、次で 402 を確認します。取得した出品の ID・URL・JPYC 受取先・forwarder・asset・金額の内訳を検証してから、掲載値をキャッシュします。キャッシュを使う時間は、支払いヘッダ付きのリクエストでは 5 分以内、402 を返すだけの支払いなしリクエストでは 30 分以内です (OpenPay 側の負荷を減らすため)。USDC の決済条件 (`/api/x402/relay/requirements`) も同じです。OpenPay で価格などを変えた場合、支払いなしの 402 に反映されるまで最大 30 分かかります。支払いは常に 5 分以内の掲載値で検証します。すぐ反映したいときは再デプロイしてください。同時に来た要求は 1 回の取得を共有し、取得に失敗したとき (404 を含む) は 5 秒だけ取り直さずに同じ答えを返します。待つあいだに USDC の決済条件が 2 回続けて取り直しになったときは、`payment terms changed while reading` を記録し、取れなかった扱い (JPYC だけの 402) にします。

JPYC は、ゲートウェイが pin を持つチェーン (Polygon `eip155:137` と Polygon Amoy `eip155:80002`) だけを売ります。それ以外のチェーンの決済条件は 402 から外し、ログに `JPYC accept on an unsupported network dropped` を 1 回だけ残します。

```sh
curl -i "$MY_RESOURCE_URL"
```

概ね次のように `accepts` を含む 402 が返れば準備完了です。

```http
HTTP/2 402
cache-control: no-store
content-type: application/json

{"x402Version":1,"accepts":[{"scheme":"exact","resource":"https://example.vercel.app/api/consult", "...":"..."}],"error":"payment_required"}
```

OpenPay は毎時自動で再検証します。確定した違反が 3 回連続すると掲載は一時非表示になり、問題を修復すれば自動的に復帰します。

## USDC (Base) 併売と x402 Bazaar 掲載

OpenPay 側で `MY_RESOURCE_ID` の出品の USDC 面を有効化し、OpenPay 側 USDC 面に登録した受取先と `EXPECTED_USDC_RECIPIENT` が一致することを確認して再デプロイします。JPYC と同じ受取先なら同じアドレスを設定できます。ゲートは v1・v2・厳密な base64 検査を通った `PAYMENT-REQUIRED` ヘッダ内の全受取先と、network・asset・scheme・amount の整合性を検証してから USDC 面を提示します。あわせて、asset が network ごとの USDC (Base・Base Sepolia) であること、scheme が `exact`、金額が正の整数、`maxTimeoutSeconds` が正の整数で v1・v2・ヘッダーで同じ値、ヘッダーの `x402Version` が 2 であることも確かめます。合わなければ JPYC も含めて `500 accepts_unavailable` です (OpenPay が直すまで売れません)。

`EXPECTED_USDC_RECIPIENT` が未設定または空なら USDC 面を取得・提示せず、USDC 支払いも受け付けません。JPYC だけで販売する場合はこの変数を空にしてください。`MY_RESOURCE_ID` と `EXPECTED_RECIPIENT` は JPYC のみの場合も必須です。

デプロイ後、次の確認で 402 本文の `accepts` に、JPYC の条件に続いて Base USDC の条件があり、`PAYMENT-REQUIRED` ヘッダも返ることを確認します。

```sh
curl -i "$MY_RESOURCE_URL"
```

```http
HTTP/2 402
payment-required: ...

{"x402Version":1,"accepts":[{"network":"eip155:137","...":"..."},{"network":"base","...":"..."}],"error":"payment_required"}
```

この表示確認だけでは x402 Bazaar / agentic.market への掲載は確定しません。**最初の実際の USDC 購入 1 件が settle された時点**で、CDP を通じた掲載が開始されます。USDC 売上は出品者アドレスへ直接着金し、OpenPay の USDC 側手数料は 0% です。USDC requirements 面の非 2xx・通信失敗・JSON 読み取り失敗は、従来どおり JPYC のみへ縮退します。このとき、検証済みの USDC 条件のキャッシュは消さないので、支払いなしの 402 は最大 30 分 USDC を提示し続けます。その間の USDC 支払いは、キャッシュが 5 分を超えていれば 402 で止まり課金されません (5 分以内なら検証済みの条件でそのまま決済を試み、リレーが落ちていれば verify が失敗して課金されません)。404 (USDC 面の無効化・リレー停止) のときはキャッシュを消し、USDC の提示もやめます。取得できた出品 ID・受取先・決済条件が検証に失敗した場合は両レールを停止してログに理由を記録し、JPYC のみに縮退しません。

USDC の verify / settle には検証済みの決済条件も送信します。掲載内容の変更でリレーが 409 を返した場合、USDC キャッシュを破棄してその場で再取得・再検証し、新しい決済条件と `PAYMENT-REQUIRED` ヘッダを含む `402 requirements_mismatch` を返します。買い手は新しい条件を確認して再試行できます。元の支払いは自動再送しません。再取得や pin 検証に失敗した場合は 500 を返し、古い条件での支払い処理を続けません。

### Arc (Circle Gateway) でも販売する

OpenPay 本体の出品フォームで USDC 面の「Arc (Circle Gateway) でも販売する」をオンにすると、Arc (Circle の L1) の USDC でも買えるようになります。**このゲートウェイ側の追加設定はありません。** OpenPay のリレーが Arc の決済条件を返すと、ゲートウェイがそれを検証して提示します (USDC 面と同じ 2 段のキャッシュ)。

- Arc は x402 **v2 のみ**です。402 の `PAYMENT-REQUIRED` ヘッダが Base + Arc の 2 件になり、v1 の本文 (`accepts`) は従来どおり JPYC と Base USDC だけです。v1 の `X-PAYMENT` で Arc を指定した支払いは `402 payment_invalid` になります。
- **買い手は事前に Circle Gateway Wallet へ USDC を入金しておく必要があります** (以降の支払いはガス不要)。
- **売上は受取アドレスの Gateway 残高に入り、受け取るには引き出し (withdraw) が必要です** (Base は直接着金)。受取先は `EXPECTED_USDC_RECIPIENT` と同じアドレスで、**EOA (通常のウォレット) にしてください** — コントラクトウォレットでは引き出せない可能性があります。
- x402 Bazaar / agentic.market への掲載は Base 側で行われます (CDP は Arc を扱いません)。
- ゲートは Arc の受取先・ネットワーク・asset・金額 (Base と同額)・ヘッダの並びを検証し、不一致なら USDC と同じく両レールを止めます。署名先の Gateway Wallet・署名ドメイン・有効期間・ヘッダのメタ情報が合わないときは、**Arc だけを提示から外して** Base と JPYC の販売を続け、理由をログに 1 回だけ記録します。
- `PAYMENT-SIGNATURE` (x402 v2) で決済できた 200 には、Base でも Arc でも `X-PAYMENT-RESPONSE` に加えて同じ値の `PAYMENT-RESPONSE` が付きます。`X-PAYMENT` (v1) で払った 200 は `X-PAYMENT-RESPONSE` のみです。
- `openpay-x402-sdk` で動かしている出品は Arc を提示しません (このゲートウェイ版が必要です)。

## x402scan への掲載

USDC を販売していれば、`GET /openapi.json` を自動で公開します。**追加の設定はありません。** パスと origin は `MY_RESOURCE_URL` から、説明と価格 (`usdc.priceUsd`) は OpenPay の掲載情報から作ります。掲載情報は `/api/consult` とは別に読み、最大 30 分キャッシュするので、価格を変えてから文書に反映されるまで最大 30 分かかります。USDC が無効なとき、アダプタの設定が足りないとき、掲載情報や決済条件を確認できないとき、掲載の価格 (`usdc.priceUsd`) が USDC の決済条件の額と一致しないときは `404` を返します (読み取りに失敗したら 1 分は読み直しません。価格の不一致は `OpenAPI price does not match the USDC payment terms` をログに残します。OpenPay で USDC の価格を変えた直後は、掲載情報と決済条件の反映の時差で数分 404 になることがあります)。この取得に失敗しても、`/api/consult` には影響しません。必須の環境変数の不足は、ほかのルートと同じく起動時の設定エラーになります。

1. `curl -i "https://<本番のホスト>/openapi.json"` が 200 を返すことを確認します。
2. [x402scan の登録ページ](https://www.x402scan.com/resources/register)に `MY_RESOURCE_URL` を貼り、「This URL only」で登録します。Vercel のプレビュー URL は登録できません。

## 買い手テスト

Claude Desktop と `openpay-x402-mcp`、または OpenPay 対応 SDK で、支払い付きで次のような URL を呼び出します。

```text
https://your-gateway.example/api/consult?q=こんにちは
```

カタログ trust は URL の完全一致を確認します。`?q=` 付き URL に支払う買い手側では、必ず次のように gateway のホストを許可します。

```sh
ALLOWED_HOSTS=open-pay.jp,your-gateway.example
```

成功すると、本文には上流の JSON（coo-icp では `{ "answer": "..." }`）と、`X-PAYMENT-RESPONSE` ヘッダに base64 化された settle 結果が返ります（`PAYMENT-SIGNATURE` で払ったときは、同じ値の `PAYMENT-RESPONSE` も付きます）。

## 応答の一覧

処理の順番は「支払いの予約 → 支払いの検証 (verify) → 上流の呼び出し → 決済 (settle) → 回答」です。上流が失敗したら決済しません。

| 応答 | いつ | 請求 |
|---|---|---|
| `200` + 回答 + `X-PAYMENT-RESPONSE` (`PAYMENT-SIGNATURE` で払ったときは `PAYMENT-RESPONSE` も) | 決済できた | 請求済み |
| `400 q_required` | 支払いのヘッダーはあるが `q` がない | なし |
| `400 q_too_long` | 支払いのヘッダーがあり、`q` が上流の受け付ける長さを超える (coo-icp は UTF-8 で 4000 byte まで。日本語ならおよそ 1333 文字)。または JPYC で、`q` が長すぎて OpenPay の決済の本文の上限 (4096 byte) に収まらない (支払いそのものが大きすぎるときも。英数字でおよそ 2400 文字、日本語でおよそ 260 文字まで。出品の内容で変わります)。どちらも OpenPay には何も送りません。支払いなしの要求では `q` を見ません | なし |
| `402` (`payment_required`) | 支払いのヘッダーがない。決済条件を返します | なし |
| `402` (理由のコード) | 支払いが通らなかった、または決済を断られた。`error` は OpenPay の理由コード (`insufficient_funds` など)。コードの形でない値は `invalid_payment` / `payment_invalid` / `settlement_failed` に置き換えます | なし |
| `402 invalid_payment_payload` | 支払いのヘッダーが、どの支払いかを見分けられない形 (支払い者・nonce / intentSalt・有効期限などが読めない)。OpenPay には何も送りません | なし |
| `402 insufficient_validity_window` | 支払いの有効期限 (`validBefore`) までの残りが 155 秒 (上流の上限 125 秒 + 決済の猶予 30 秒) より短い。verify の前と後の 2 回確かめます。新しい支払いで出し直してください | なし |
| `402 requirements_mismatch` | USDC の relay が、送った決済条件か rail (Base / Arc) が合わないとして断った。取り直した最新の条件を返します | なし |
| `409 authorization_reserved` | 同じ支払いを、このサーバーがいま処理中か、もう決済まで進めた。`message` に「払い直さないで」と書きます。決済条件 (`accepts`) は付けません。**払い直さないでください** (最初の要求の結果を待つか、決済されていないと分かってから新しい支払いを) | 最初の要求しだい |
| `405` | 支払いのヘッダーをつけた `HEAD`。何も動かしません (支払いなしの `HEAD` には 402 のヘッダーだけを返します) | なし |
| `429` (`Too Many Requests`) | Vercel WAF のレート制限を入れているとき (下の「レート制限」)、同じ IP からの支払いつきの要求が上限を超えた。Vercel がゲートウェイの手前で返すので、本文はこのゲートウェイの JSON ではなく、決済条件も付きません。この要求では verify・上流・決済は動きません。**ただし、同じ支払いを前にも送っていて、その応答を受け取れていないなら、前の要求で決済されていることがあります。429 だけを見て新しい支払いを作らないでください。同じ支払いで再試行し、それが決済条件つきの 402 になっても、前の要求が決済されていないと確かめてから払い直してください。** 初めて送った支払いなら、時間をおいて同じ支払いで再試行できます (有効期限までの残りが 155 秒より短くなると `402 insufficient_validity_window`) | この要求では なし |
| `500 accepts_unavailable` | 出品を確認できない (未掲載・非公開・不一致・OpenPay の一時停止)、またはアダプタの設定が足りない (OpenPay には何も聞きません) | なし |
| `500 payment_verification_failed` / `payment_settlement_failed` | 検証済みの決済条件が受取先の設定と合わなくなった、または出品の決済条件から支払いを見分ける鍵を作れない (OpenPay には何も送りません)。または、USDC の relay が決済条件の不一致 (409) で断ったあと、新しい決済条件を取得・確認できなかった (relay が断っているので決済されていません) | なし |
| `502 upstream_error` | 上流が失敗した、または 125 秒以内に答えなかった。決済しません | なし |
| `503 payment_service_unavailable` | OpenPay が検証の結果を返せなかった (応答なし・429・5xx・リダイレクトなどその他の状態・200 でも本文が読めない)。上流も決済も動かしません。有効期限までの残りが 155 秒以上あれば、時間をおいて同じ支払いで再試行できます | なし |
| `502 settlement_pending` | OpenPay が 202 を返した。JPYC では、OpenPay が送った決済の確定を待ちきれなかったときのほか、同じ支払いがすでに使われていたときや、同じ支払いの決済が別に進んでいるときも 202 になります。**回答は返しません。** 請求されている (これから請求される) ことがあるので、払い直さないでください。OpenPay の応答の本文が JSON のオブジェクトとして読めたときだけ、それを `X-PAYMENT-RESPONSE` (`PAYMENT-SIGNATURE` で払ったときは `PAYMENT-RESPONSE` も) に入れます。取引ハッシュは OpenPay が入れたときだけあり、空 (`null`) のこともあります | 請求されうる |
| `500 settlement_unknown` | 決済の結果が分からない (OpenPay の応答なし・5xx・リダイレクトなどその他の状態・200 でも本文が成功とも失敗とも読めない)。**回答は返しません。** | 分からない |

JPYC では、この 2 つの前に、OpenPay に決済の状態を問い合わせます (verify が予約の token を返した要求だけ)。OpenPay が「この要求の settle が送った取引で決済された」(`reservation: 'matched'`) と答えたら、`200` と回答を返します。領収ヘッダー (`X-PAYMENT-RESPONSE`) は `{ success: true, transaction, network, payer }` だけです (OpenPay の署名つき領収は付きません)。各問い合わせの前に 2・5・10 秒待って最大 3 回聞き (応答がすぐ返れば、settle の終わりからおよそ 2・7・17 秒後)、確かめられなければ上の 2 つのどちらかを返します。問い合わせを始めるのは settle の終わりから 30 秒以内、かつ要求を受けてから 270 秒以内だけで、1 回は 20 秒で打ち切ります。そのぶん、応答が最大 50 秒ほど遅れます。

最後の 2 つ (JPYC で状態を確かめられなかったときも含む) は、買い手が請求されたのに回答を受け取れないことがあります。ゲートウェイは回答を保存しないので、渡し直せません (共有ストアが必要で、未対応です)。この 2 つはサーバーログに `settle pending, content not delivered` / `settle outcome unknown, content not delivered` として残ります (時刻・rail・HTTP の状態だけで、支払いの中身・支払い者・取引ハッシュは残しません)。ログの保存の期間と、失敗に気づく方法は下の「ログの保存と通知」を見てください。JPYC で状態を問い合わせたときは、その前に `status check did not confirm settlement (jpyc, <理由>)` も残ります。問い合わせで確かめて回答を渡せたときは、`settle pending, settled per status check (jpyc)` / `settle outcome unknown, settled per status check (jpyc)` が残ります (決済を確かめて回答の応答を作ったことを示します。応答が買い手に届いたかまでは分からないので、問い合わせがあれば下の手順で確かめてください)。買い手から問い合わせがあったら、次のように確かめて、個別に対応してください。買い手が取引ハッシュを持っているのは、JPYC の `502 settlement_pending` で OpenPay がその値を入れたときだけです (`X-PAYMENT-RESPONSE` の `transaction`)。`500 settlement_unknown` には領収ヘッダーが付かないので、支払い者のアドレスと時刻で探します。見つからないときも、すぐに「請求されていない」とは答えないでください (確定が遅れていることや、探し方が合っていないことがあります)。

- JPYC (Polygon): OpenPay の forwarder コントラクトを通るので、受取アドレスへの入金の送り手は支払い者ではなく forwarder です。取引ハッシュがあればその取引を、なければ支払い者からその時刻に forwarder へ JPYC が送られた取引を開き、同じ取引の中に受取アドレスへの送金 (と forwarder の `Settled` イベント) があるかを見ます。
- USDC の Base: 支払い者から受取アドレスへの直接の入金を、ブロックエクスプローラーで確かめます。
- USDC の Arc: 売上は受取アドレスの Gateway 残高にまとめて入ります (チェーン上の 1 件ずつの入金としては見えず、決済できたときの `transaction` も取引ハッシュではなく Circle Gateway の受付番号です)。Gateway 残高はアドレスごとの合計なので、ほかの購入・引き出し・反映の遅れと混ざり、**1 件の購入が決済されたかを残高から言い切る方法はいまのところありません** (残高は目安です)。

OpenPay への呼び出しには上限時間があります (出品と USDC の決済条件の読み取りは 5 秒。同時の要求が待つ 1 回の取得は 6 秒で切り、待つあいだに決済条件が取り直しになったら、もう 1 回だけ読みます。verify は 35 秒、settle は 60 秒)。上流は 125 秒で打ち切ります。1 回の購入は長くてもおよそ 260 秒 (JPYC で決済の状態を問い合わせたときはおよそ 290 秒。要求を受けてから 270 秒を過ぎたら問い合わせを始めません) で、関数の上限 (`maxDuration`) は 300 秒です。

上流が失敗したとき (`502 upstream_error`・未課金) は、`upstream failed, not charged (<rail>, <失敗の種類>)` が残ります。失敗の種類は、次の決まった言葉だけです。

| 種類 | 意味 |
| --- | --- |
| `conflict` | coo-icp: 会話を空にしてから質問を送るまでに、会話の版が変わった。主な原因は、別のインスタンスが同じ identity を同時に使ったことです |
| `cleared` | coo-icp: 回答を作っている間に、会話が空にされた。主な原因は `conflict` と同じです |
| `busy` | coo-icp: 同じ identity の要求がまだ動いているか、canister 全体の上限 (同時の数・1 分の回数・保存の量) に当たった。canister の応答からは、どちらか分かりません |
| `failed` | coo-icp: モデルから使える回答を得られなかった、または間に合わずに回答を保存できなかった |
| `invalid` | coo-icp: canister が質問を受け付けなかった (空白だけの `q` など) |
| `in_progress` | coo-icp: 同じ番号の要求がまだ処理中。番号は毎回変えるので、SDK が通信の失敗のあとに別の要求として送り直したときだけ起きます |
| `queue_full`・`queue_timeout` | coo-icp: このインスタンスで順番を待つ列があふれた・待つうちに 120 秒たった |
| `no_identity` | coo-icp: 使える identity が残っていない (canister との通信の失敗が短い間に続いたとき) |
| `deadline` | coo-icp: 呼び出しの途中で 120 秒たった |
| `agent_error`・`clear_error`・`send_error` | coo-icp: canister の呼び出しの失敗 (接続の準備・会話を空にする・質問を送る)。通信の失敗のほか、canister が処理を途中でやめたときと、このサーバーの時計が IC と数分以上ずれているときも含みます |
| `http_<状態>`・`timeout`・`network`・`invalid_json` | `http` アダプタ: 上流の 2xx 以外の状態・30 秒の時間切れ・通信の失敗・JSON でない本文 (空の本文を含む) |
| `not_serializable`・`error` | 結果を JSON にできない・そのほか |

時間切れのあとに起きた失敗は、通信の失敗でも `deadline` (coo-icp)・`timeout` (`http`) と書きます。`http` では、リダイレクトをたどれなかったときと、`UPSTREAM_URL` に `user:pass@` を含むなどで要求を送れなかったときも `network`、本文が途中で切れたときは `network` か `invalid_json` です。アダプタが終わらず 125 秒で打ち切ったときは、`upstream timed out, not charged (<rail>)` です。

上流が動いたあとに決済を断られたとき (`402` と理由のコード。USDC の relay が 409 で断ったあと新しい決済条件を取り直せなければ `500 payment_settlement_failed`) は、`settle refused after upstream ran (<rail>, HTTP <状態>, <理由のコード>)` が残ります。買い手には請求していませんが、上流は 1 回動いています。OpenPay が短い理由のコードを返さなかったときは `no reason code` と書きます。アドレスや取引ハッシュを残さないため、16 進が 32 文字以上続く値も `no reason code` にします (このとき、買い手への 402 の `error` にはその値がそのまま入ります)。

### ログの保存と通知 (Vercel)

- **保存の期間はプランで決まります。** Vercel の実行ログは Hobby で 1 時間、Pro で 1 日、Observability Plus を付けると 30 日です (一度に見られるのは連続 14 日分。2026-12 時点。[Runtime Logs](https://vercel.com/docs/logs/runtime))。買い手からの問い合わせに後から答えるには、まず自分のプランの期間を確かめてください。
- **Log Drain で外に送るときは注意してください。** Drain の記録には、クエリつきの要求のパス・IP アドレス・User-Agent の欄があります。買い手の質問 (`q`) もパスの一部として送り先に渡りえます。期間を延ばすだけなら、外に送らない Observability Plus で足ります (そのぶん、`q` が Vercel のログに残る期間も延びます)。
- **失敗に早く気づくには通知を作ります。** ログは見に行かないと気づけません。Observability Plus があれば、Vercel の Monitor で `/api/consult` の 5xx が 5 分間に 1 件でも出たら知らせる設定ができます (種類は custom、数えるのは `vercel.cdn_request.count`、フィルターは `requestPath:/api/consult AND httpStatus >= 500`、窓は 5 分、条件は 0 を超えたら)。作ったら、テストの通知を送って届くことを確かめてください。この通知で `502 settlement_pending` と `500 settlement_unknown` も拾えます。決済を断られた 402 と、200 が買い手に届かなかったことは拾えません。WAF のレート制限が返した 429 も、5xx ではないので拾えません (Vercel の Firewall の画面で見ます)。

### レート制限 (Vercel WAF)

支払いのヘッダーがある `GET` は、予約を取れれば OpenPay の検証に進み、検証が通って期限にも余裕があれば、決済の前に上流を動かします。1 つの送り手に繰り返し動かされるのを抑えるには、Vercel の WAF でレート制限を入れます。**リポジトリには含まれず、Deploy ボタンで建てても入りません。** 出品者が自分のプロジェクトに設定してください (料金とプランごとのルールの数は [Rate Limiting](https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting) と [Usage & Pricing](https://vercel.com/docs/vercel-firewall/vercel-waf/usage-and-pricing)。Hobby はレート制限のルールが 1 件までです)。

例: 支払いのヘッダーがある `/api/consult` の要求を、IP ごとに 60 秒 20 回までにする。

```sh
vercel firewall rules add "Rate limit paid consult" --project your-project \
  --condition '{"type":"path","op":"eq","value":"/api/consult"}' \
  --condition '{"type":"header","op":"ex","key":"x-payment"}' \
  --or \
  --condition '{"type":"path","op":"eq","value":"/api/consult"}' \
  --condition '{"type":"header","op":"ex","key":"payment-signature"}' \
  --action rate_limit --rate-limit-window 60 --rate-limit-requests 20 \
  --rate-limit-keys ip --rate-limit-action log
vercel firewall diff --project your-project      # publish は、前からある下書きもまとめて公開します
vercel firewall publish --project your-project
```

- まず `log` (記録だけ) で公開し、Vercel の Firewall の画面で数え方を確かめてから、`--rate-limit-action rate_limit` (429 を返す) に変えて公開し直してください。変えるときは `rules update` に `--action rate_limit` と窓・回数・鍵も付けます。
- 空でない偽の支払いヘッダーを付けた `HEAD` を上限より多く送れば、何も売らずに試せます。`log` のあいだはすべて 405 のままで (超えた分は Firewall の画面に記録される)、429 に変えると、超えた分が 429 になります。
- WAF が数えるのは、値にかかわらず支払いのヘッダーがある要求です。検証の前に断られる要求や `HEAD` も 1 回と数えます。
- 回数は上流の余裕に合わせてください。上の 20 回は、coo-icp の全体の上限 (1 分 60 回) を目安に決めた値で、上流の枠を必ず残す保証ではありません (窓の境目をまたぐと、60 秒のあいだに 20 回より多く通ることがあり、同時に動く数も制限しません)。支払いのヘッダーがどちらもない要求は上流を動かさないので、対象にしていません。
- **止められないもの:** 多くの IP に分けた要求。回数は Vercel の地域ごとに数えるので、地域をまたぐと合計は上限を超えます。逆に、同じ IP を共有する買い手はまとめて数えられます。

### 同じ支払いの二重処理を防ぐ仕組み (予約) と、その限界

verify の前に、支払い (authorization) ごとの予約を取ります。同じ支払いが同時にもう一度来たり、決済まで進んだあとにもう一度来たりしたら、上流を動かさずに `409 authorization_reserved` を返します。

- 予約は、決済 (settle) を送る前に終わったとき (verify が通らない・OpenPay が答えない・上流が失敗した) には外します。請求していないので、同じ支払いで出直せます。上流が時間切れのときは、上流の呼び出しが実際に終わってから外します。
- 決済を送ったら、結果にかかわらず支払いの有効期限まで (長くても 8 日) 残します。決済を断られた (402) あとに同じ支払いを送っても 409 になるので、新しい支払いで出し直してください。上流が 125 秒で時間切れになった (502) あとも、上流の呼び出しが終わるまでは 409 になります (どちらも請求はありません)。
- 期限で忘れるのは、決済を送ったあとに残した予約だけです (処理中の予約は期限を過ぎても残し、上流の時間切れでは呼び出しが実際に終わってから外します)。サーバーが再起動すると、予約はすべて失われます。決済の結果が分からなかった (`502 settlement_pending` / `500 settlement_unknown`) 支払いを期限のあとに送り直すと、決済条件つきの 402 になります。払い直す前に、最初の支払いが決済されたかを確かめてください。
- 予約の鍵は OpenPay の SDK と同じです。JPYC は支払い者・intentSalt・有効期限と出品の分割の条件です。USDC は network・asset (出品者が確かめた条件から取ります)・支払い者・nonce なので、同じ nonce を v1 と v2 で送っても 1 つの支払いです。

この仕組みで**守れないこと**:

- 予約はサーバーの 1 つのプロセスの中だけで効きます。Vercel の別のインスタンスに届いた同じ支払いは止められず、上流がもう一度動きます (共有ストアが必要で、未対応です)。JPYC は OpenPay の facilitator が支払いを最初に verify した URL に結びつけるので、facilitator が verify のときにその記録を残して読めたかぎり、別の `q` で使い回されると verify で断られ、上流も動かず、決済もされません (記録は OpenPay 側の KV の調子しだいで、残せなかった・読めなかったときはこの照合が効かず、上流が動きます)。同じ URL (同じ `q`) で使い回されると上流は 2 回動きますが、OpenPay は 2 回目の決済を「進行中」(202) として扱うので、回答を渡すのは 1 回です (2 回目は `502 settlement_pending`。支払いのヘッダーは他人に渡さないでください)。USDC の Base には relay 側の同じ仕組みがありません (Arc は relay が 15 分間、同じ支払いを止めます)。
- JPYC の facilitator が verify で返す予約の token は settle に渡し、settle が進行中・不明のときの状態の問い合わせにも使います。OpenPay は、この token の settle が送った取引で決済されたときだけ `matched` と答えるので、同じ支払いを別のインスタンスに送っても、回答が渡るのは 1 回までです。token を受け取れなかった要求 (同じ支払いの 2 回目など) は問い合わせません。token が返らなかったときはサーバーログに `verify ok without reservation token (jpyc)` と残ります。
- JPYC で払い直さずに再試行するときは、同じ URL (同じ `q`) で送ってください。facilitator は最初に verify した URL に支払いを結びつけます。
- 資金のあるウォレットが新しい署名を作り続ければ、上流を失敗させたまま何度でも呼べます (予約は同じ署名の使い回ししか止めません)。これを抑えるのは Vercel の WAF のレート制限 (上の「レート制限」) ですが、IP ごとなので、多くの IP に分けられると止まりません。

## 守れること・守れないこと

このゲートウェイは、OpenPay (facilitator・relay・その記録) の答えを信じて動きます。署名やチェーンを自分では確かめず、settle の成功と状態の問い合わせの `matched` をそのまま信じます。OpenPay が誤ったり乗っ取られたりすれば、回答をただで渡すことも、買い手が請求だけされることも起こりえます。下の表はその前提の上での話です。テストと支払いなしの 402 の比較で確かめたもので、実際の購入では各 rail とも確かめきれていません。対応するコードと設計は [docs/DESIGN.md](docs/DESIGN.md) §24 の表にあります。

| 何を | 誰を守るか | 守れるか | 理由・代わりの手段 |
|---|---|---|---|
| 出品者の受取先 | 出品者 | 守れる | OpenPay の出品の受取先が `EXPECTED_RECIPIENT` / `EXPECTED_USDC_RECIPIENT` と違えば売りません (pin) |
| forwarder・トークン・チェーン | 出品者 | 決まった組み合わせの中だけ | ゲートウェイが持つ組み合わせ (JPYC は Polygon・Polygon Amoy の forwarder と JPYC、USDC は Base・Base Sepolia の USDC、Arc はそれぞれと対になる Arc のチェーンと Gateway Wallet) にない値では売りません。組み合わせの中のほかのチェーン (テストネットを含む) への書き換えは止めません |
| 価格・取り分と手数料の比率・feeReceiver の値 | 出品者 | 守れない | 固定しません。価格は出品者が OpenPay で決め、比率と feeReceiver は OpenPay の facilitator が照合します。JPYC の出品の `maxTimeoutSeconds` の値と、Base USDC の `resource` と `extra` も確かめていません (買い手の支払いの有効期限は、verify の前後で 155 秒以上残っているかを確かめます。Arc の `extra` は確かめます) |
| 上流が失敗したら決済しない | 買い手 | 守れる | 上流のあとに settle します (失敗は未課金の 502) |
| settle が進行中・結果不明なら回答を渡さない | 出品者 | 守れる | 回答を渡すのは settle の成功か、JPYC で OpenPay が `matched` と答えたときだけです |
| 請求されたのに回答なし | 買い手 | 守れない | settle が進行中・不明で、状態の問い合わせ (JPYC だけ。USDC は進行中・不明ならそのまま) でも確かめられなかったとき (応答が失われた・token を受け取れなかった・送った取引の revert や置き換え・最後の問い合わせより遅い確定) と、settle は成功したが 200 の応答が買い手に届かなかったとき (接続が切れたなど) に起こりえます。回答を保存しないので渡し直せません (共有ストアが要る・未対応)。上の「応答の一覧」の手順で確かめて個別に対応します |
| 同じ支払いで上流が 2 回動く | 出品者 | 1 つのインスタンスの中だけ守れる | 同じインスタンスの中では、同じ支払いの同時の送信と、決済を送ったあとの再送を止めます。上流が失敗した (決済していない) 支払いは予約を外すので、同じ支払いで出直すと上流はもう一度動きます (請求はありません)。予約はプロセスの中だけです。別のインスタンスに届いた同じ支払いは、同じ `q` なら上流が 2 回動き、回答の受け渡しだけが 1 回に収まります (JPYC)。別の `q` を断れるのは、OpenPay の KV に記録が残って読めたときだけです |
| 上流がただで動く | 出品者 | 守れない | 上流は決済の前に動くので、上流が失敗したときや、上流のあと settle が断られたときは、請求なしで上流が動いたことになります。資金のあるウォレットが新しい署名を作り続ければ、これを何度でも起こせます。Vercel WAF のレート制限を入れると、1 つの IP からの回数は抑えられます (多くの IP に分けられると止まりません)。Deploy ボタンで建てた場合は入っていないので、出品者が入れます (上の「レート制限」) |
| 上流を直接呼ばれる | 出品者 | 守れない | ゲートウェイは上流への入口を閉じません。上流を誰でも呼べるなら、支払いなしで使われます (ゲートウェイの WAF では防げません)。上流の側で別に制限してください。`http` アダプタはヘッダーでの認証に対応していませんが、上流がクエリの鍵を受け取れるなら `UPSTREAM_URL` に含められます (`q` 以外のクエリはそのまま送り、記録にも応答にも出しません)。既定の coo-icp も同じで、canister は匿名でなければ誰の identity の呼び出しも受けます (入場の制限なし。coo-icp の README の Known gaps)。`IC_IDENTITY_SEED` を秘密にしても守れるのは会話の中身だけで、入口は閉じません。同時 20 件・1 分 60 回の上限は全員の合計なので、直接呼ぶ人が枠を埋めると、支払った要求が `502 upstream_error` (未課金) になります |
| 払えない売り物に署名させない | 買い手 | 設定の欠けは守れる | アダプタの設定が欠けていれば 402 を見せません。長すぎる `q` は、署名のあと OpenPay に送る前に `400 q_too_long` で断ります (請求なし) |
| 質問・回答・支払いデータを記録しない | 買い手 | このアプリの記録では守れる | `q` は URL のクエリとして OpenPay・上流に届き、プラットフォームのアクセスログにも残りえます (下の「プライバシー」) |
| Arc の 1 件ずつの入金 | 出品者 | 確かめられない | 売上は Gateway 残高にまとめて入ります |
| テストネットの条件 | 出品者 | 本番でも通る | Polygon Amoy・Base Sepolia の条件は本番でも受け付けます (買い手の損はありません) |
| `X-Powered-By` を出さない・`X-Content-Type-Options: nosniff` | — | 守りとして数えない | 衛生のための設定です |

## プライバシー

このゲートウェイのアプリケーションは、設定不足・出品取得失敗・受取先や決済条件の不一致・予約で断ったこと・予約の token の有無・上流の失敗・coo-icp の会話を消せなかったこと・OpenPay の検証や決済の結果が得られなかったこと・決済の状態の問い合わせの結果・上流が動いたあとに決済を断られたことについて、固定の理由 (と rail の名前、HTTP の状態、上流の失敗の種類、OpenPay の短い理由のコード) だけをサーバーログに記録します。ログに質問、回答、支払いデータ、ウォレットアドレス、リソース URL は書きません。応答は別です。`200` の `X-PAYMENT-RESPONSE` には決済の結果 (支払い者や取引の番号など) が入ります。402 の決済条件 (`accepts`) には、`MY_RESOURCE_URL` に要求のクエリ (`q` を含む) を付けた URL と出品者の受取アドレスが入ります。`502 settlement_pending` の `X-PAYMENT-RESPONSE` には、OpenPay の応答の本文が JSON のオブジェクトとして読めたときだけ、それが入ります (どれも要求した本人への応答です)。このアプリが `/api/consult`・`/openapi.json` の GET と HEAD に返す応答は、すべて `Cache-Control: no-store` です (Next.js やプラットフォームが自動で返す応答、たとえば対応しないメソッドへの 405 は含みません)。

ただし、構造上 `q` はリソース URL のクエリとして OpenPay に、また上流（coo-icp または `UPSTREAM_URL`）に届きます。Vercel などのプラットフォームアクセスログにも記録される可能性があります。Log Drain を設定すると、その送り先にも渡りえます。このリポジトリだけでそれら外部ログを制御することはできません。

## 検証

```sh
npm run typecheck   # next typegen で型を作ってから tsc --noEmit (clone 直後でも通ります)
npm run lint
npm test
npm run build
```

`next-env.d.ts` は Next.js が作り直すファイルなので、git では追跡しません (Next.js 16 の推奨)。
