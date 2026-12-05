# CMS-Stellorbit
<!-- push verification: 2026-11-04 -->

stellorbit.net 向け独立記事管理 CMS（Web UI）

## 構成
- **CMSサーバー / API**: Node.js (`scripts/dev-cms.mjs`, ポート `8322`)
- **Web UI**: `scripts/dev-cms.html`
- **対象サイト**: `Website-Stellorbit` (`../Website-Stellorbit` または `WEBSITE_ROOT` 環境変数)

## 起動方法

### Web UI モード
```bash
pnpm start
# または
pnpm run cms
```
ブラウザで `http://localhost:8322` を開きます。

## テスト
```bash
pnpm run test:standalone
```

## 設定 (.env)
`.env.example` を `.env` にコピーして環境に合わせて変更可能です。
- `WEBSITE_ROOT`: Webサイト本体のパス（デフォルト: `../Website-Stellorbit`）
- `CMS_PORT`: CMSサーバーポート（デフォルト: `8322`）

## Cloudflare Worker 版（stellorbitnet-cms）のセキュリティ設定

Worker 版は GitHub の PAT でサイトのリポジトリへ書き込むため、Cloudflare Access による認証を前提にしています。
Worker 自身も Access の JWT（署名・`iss`・`aud`・有効期限）を検証し、設定が無い場合は全リクエストを 503 で拒否します。

### Cloudflare Access の設定
1. Zero Trust の Access > Applications で、この Worker のホスト名を保護する Self-hosted アプリケーションを作成する。
2. アプリケーションの **Application Audience (AUD) Tag** と、Zero Trust の **Team domain**（`<team>.cloudflareaccess.com`）を控える。
3. `wrangler.toml` の `[vars]` に次の 2 行を追加してデプロイする。
   - `CF_ACCESS_TEAM_DOMAIN = "<team>.cloudflareaccess.com"`
   - `CF_ACCESS_AUD = "<AUD Tag>"`
4. デプロイ後、Access を通した URL で CMS が開くこと、`Cf-Access-Jwt-Assertion` ヘッダー無しの直接アクセスが 401 になることを確認する。

### 補足
- `preview_urls = false` により、バージョン別プレビュー URL は無効です。`workers.dev` の URL も Access の保護対象に含めてください。
- `GITHUB_PAT` は `wrangler secret put GITHUB_PAT` で設定します。権限は対象リポジトリの Contents への Read and write のみに絞ってください。
- 静的ファイル（画面本体）の配信は Access が保護します。Worker の検証が掛かるのは API・画像配信です。
