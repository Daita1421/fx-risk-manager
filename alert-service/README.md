# TradingView 通知履歴（表示専用）
FXロット計算ツール「チャートで決める」の TradingView 横にある「アラート履歴」を開きます。受信して保存した順の新しいものを先頭に表示し、時刻は日本時間です。30日以内の最新100件を表示。業者ごとの残高、取引履歴、損切り、注文処理には接続しません。

## 運用を開始する前に
- この変更は GitHub Pages の画面と、別に置く HTTPS の Cloudflare Worker/D1 を組み合わせます。GitHub Pages だけでは POST の受信や履歴保存ができません。ホスティングの契約や既存環境を確認してから進めてください。
- Worker の環境変数は `APP_ORIGIN`（FXツールのオリジン、末尾のスラッシュなし）、`ALERT_INGEST_KEY` と `ALERT_READ_TOKEN`（用途を分け、32文字以上の別々のランダム値）です。設定値は Worker の secrets に入れ、コードやGitHub・チャットには載せません。通知本文にパスワード・口座・注文情報を含めないでください。
- `wrangler.example.toml` をローカルで `wrangler.toml` にコピーして D1 の ID とオリジンを設定し、`schema.sql` を対象の D1 に適用して Worker をデプロイ。TLS と Cloudflare エッジでの実送信元 IP を確認し、公開デバッグポートやリクエストの URL・認証ヘッダーを含むログを残さないでください。TradingView の公式送信元の変更に注意。2FA を有効にして、TradingView ウェブ版の個別アラートに Webhook を設定します。
- Webhook URL は `https://受信先/tv/専用の送信識別子`（閲覧キーとは別。漏えい防止のため共有しない）。Webhook アラートのメッセージ例：
  ```json
  {"symbol":"{{exchange}}:{{ticker}}","timeframe":"5","message":"テスト通知","fired_at":"{{timenow}}"}
  ```
  時間足はアラートの設定値に合わせます。FXツールのアラート履歴に閲覧キーだけを入力します。受信先は画面のコードで固定し、別の環境に配備する場合は endpoint 定数を変更します。キーは表示中のメモリにだけ置き、閉じるとクリアします。
- 最初は実取引と無関係な1件で、TradingView のログの送信結果とツールの表示を照合。次いで2件目が先頭に並ぶこと、無認証では中身が見えないことを確認します。Webhook 設定前の履歴は自動で入りません。受信側に届かなかった通知も載りません。実機での確認後に本番反映します。

公式：[Webhook](https://www.tradingview.com/support/solutions/43000529348-how-to-configure-webhook-alerts/)／[利用条件](https://www.tradingview.com/policies/)。
