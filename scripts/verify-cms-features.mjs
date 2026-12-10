/* global window, document, DataTransfer, ClipboardEvent, DragEvent, ClipboardItem */
// サムネイル指定・見出しIDの連番・反映状況の検証。保存・登録のAPIは模擬する。
import path from 'node:path';
import { assignHeadingIds } from '../src/headings.js';
import { fetchDeployStatus } from '../src/deploy-status.js';

const ids = (html) => Array.from(html.matchAll(/<h[1-4][^>]*\sid="([^"]*)"/g), (m) => m[1]).join(',');

function verifyServerIds(check) {
  const fresh = assignHeadingIds('<h2>あ</h2><h3>い</h3><h3>う</h3><h2>え</h2><h3>お</h3>');
  check('ID: 連番を付与', ids(fresh) === 'section1,section1-1,section1-2,section2,section2-1', fresh);
  const kept = assignHeadingIds('<h2 id="intro">a</h2><h3>b</h3><h2>c</h2>');
  check('ID: 既存IDは維持して位置を数える', ids(kept) === 'intro,section1-1,section2', kept);
  const inserted = assignHeadingIds('<h2 id="section1">a</h2><h2>b</h2><h2 id="section2">c</h2><h2>d</h2>');
  check('ID: 途中への挿入は未使用の番号', ids(inserted) === 'section1,section3,section2,section4', inserted);
  check('ID: 再実行で変化しない', assignHeadingIds(inserted) === inserted);
  const skipped = '<!-- <h2>x</h2> --><h2></h2><h3>子だけ</h3>';
  check('ID: コメントと空見出しは対象外',
    assignHeadingIds(skipped) === '<!-- <h2>x</h2> --><h2></h2><h3 id="section1-1">子だけ</h3>', assignHeadingIds(skipped));
}

async function verifyDeployModule(check) {
  const now = Date.parse('2026-01-01T01:00:00Z');
  const run = (extra) => ({ app: { slug: 'cloudflare-workers-and-pages' }, head_sha: 'abcdef012345',
    started_at: '2026-01-01T00:59:00Z', status: 'completed', conclusion: 'success', ...extra });
  const states = async (runs, status = 200) => (await fetchDeployStatus({}, {
    now, fetcher: async () => new Response(JSON.stringify({ check_runs: runs }), { status }),
  }))[0].state;
  check('反映: 成功', (await states([run()])) === 'success');
  check('反映: 失敗', (await states([run({ conclusion: 'failure' })])) === 'failure');
  check('反映: ビルド中', (await states([run({ status: 'in_progress', conclusion: null })])) === 'building');
  check('反映: 長時間の実行中', (await states([run({ status: 'in_progress', started_at: '2026-01-01T00:00:00Z' })])) === 'stalled');
  check('反映: 記録なし', (await states([run({ app: { slug: 'github-actions' } })])) === 'waiting');
  check('反映: 取得上限', (await states([], 403)) === 'error');
  check('反映: 最新の実行を採用', (await states([run({ started_at: '2026-01-01T00:00:00Z', conclusion: 'failure' }), run()])) === 'success');
  const auths = [];
  const result = await fetchDeployStatus({ GITHUB_TOKEN: 't' }, { now, fetcher: async (url, init) => {
    auths.push(Boolean(init.headers.Authorization));
    return new Response(JSON.stringify({ check_runs: [run()] }), { status: init.headers.Authorization ? 401 : 200 });
  } });
  check('反映: 無効なトークンは外して再取得', result.every((r) => r.state === 'success') && auths.filter((a) => !a).length === 2);
  check('反映: 通信失敗', (await fetchDeployStatus({}, { fetcher: async () => { throw new Error('x'); } }))[0].state === 'error');
}

// 指定サイズの PNG をページ内で作る
async function makePng(page, width, height) {
  const base64 = await page.evaluate(([w, h]) => {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    context.fillStyle = '#c96';
    context.fillRect(0, 0, w, h);
    return canvas.toDataURL('image/png').split(',')[1];
  }, [width, height]);
  return { name: `${width}x${height}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64') };
}

async function inspect(page, dataUrl) {
  return page.evaluate(async (url) => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return `${url.slice(0, url.indexOf(';'))} ${image.naturalWidth}x${image.naturalHeight}`;
  }, dataUrl);
}

// 貼り付けまたはドロップのイベントを、画像ファイル付きで送る
async function dispatchFile(page, type, selector, file) {
  await page.evaluate(([eventType, target, name, mime, base64]) => {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], name, { type: mime }));
    const init = { bubbles: true, cancelable: true };
    const event = eventType === 'paste'
      ? new ClipboardEvent('paste', { ...init, clipboardData: transfer })
      : new DragEvent(eventType, { ...init, dataTransfer: transfer });
    document.querySelector(target).dispatchEvent(event);
  }, [type, selector, file.name, file.mimeType, file.buffer.toString('base64')]);
}

async function waitCount(page, list, count) {
  for (let i = 0; i < 100 && list.length < count; i++) await page.waitForTimeout(50);
  return list.length === count;
}

export async function verifyFeatures(check, context, base, slug, shotDir) {
  verifyServerIds(check);
  await verifyDeployModule(check);

  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const uploads = [];
  const creates = [];
  await page.route('**/api/posts/upload-thumbnail', (route) => {
    uploads.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: true } });
  });
  await page.route('**/api/posts/create', (route) => {
    creates.push(route.request().postDataJSON());
    return route.fulfill({ json: { success: false, error: 'テスト' } });
  });
  await page.route('**/api/deploy-status', (route) => route.fulfill({ json: { targets: [
    { key: 'site', label: '公開サイト', state: 'success', sha: 'abcdef0', url: 'https://dash.example/1' },
    { key: 'cms', label: 'CMS', state: 'stalled', url: 'javascript:alert(1)' },
  ] } }));
  page.on('dialog', (dialog) => dialog.dismiss());

  const large = await (async () => {
    await page.goto(`${base}/?editor=${slug}`);
    await page.waitForFunction(() => window.editorContentReady);
    return makePng(page, 2400, 2000);
  })();
  const small = await makePng(page, 300, 200);

  await page.locator('.editor-header .deploy-chip').first().waitFor();
  const chips = await page.locator('.editor-header .deploy-chip').evaluateAll((list) => list.map((e) => `${e.tagName} ${e.textContent}`));
  check('反映状況を執筆画面に表示', chips.join('|') === 'A 公開サイト: ✅ 反映済み|SPAN CMS: ⚠️ 15分以上実行中', chips.join('|'));
  check('起動ボタンを削除', (await page.locator('#btn-dev-action, #status-indicator').count()) === 0);
  check('起動APIを削除', (await page.evaluate(async () => (await fetch('/api/dev-server/status')).status)) === 404);

  // 保存される本文で比較する（表示用の属性は含まない）
  const canvasBefore = await page.evaluate(() => window.getLatestContent());
  await page.locator('#btn-editor-thumb').click();
  check('サムネのダイアログを開く', await page.locator('#thumbnail-modal.active').isVisible());
  await page.screenshot({ path: path.join(shotDir, 'cms-thumbnail-modal.png') });
  await page.locator('#editor-thumb-file').setInputFiles(large);
  check('ファイル指定で登録', await waitCount(page, uploads, 1) && uploads[0].slug === slug, uploads.length);
  check('大きい画像は1200x630のWebP', (await inspect(page, uploads[0].imageBase64)) === 'data:image/webp 1200x630');
  await dispatchFile(page, 'dragover', '#thumbnail-modal .modal-title', small);
  check('ドラッグ中の強調表示', (await page.locator('#thumbnail-modal.drag-active').count()) === 1);
  await dispatchFile(page, 'drop', '#thumbnail-modal .modal-title', small);
  check('ドロップで登録', await waitCount(page, uploads, 2), uploads.length);
  check('小さい画像は拡大しない', (await inspect(page, uploads[1].imageBase64)) === 'data:image/webp 300x200');
  await page.waitForFunction(() => document.getElementById('editor-thumb-status').textContent.startsWith('✅'));
  await dispatchFile(page, 'paste', '#editor-thumb-drop', small);
  check('Ctrl+Vで登録', await waitCount(page, uploads, 3), uploads.length);
  await page.waitForFunction(() => document.getElementById('editor-thumb-status').textContent.startsWith('✅'));
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 20;
    canvas.getContext('2d').fillRect(0, 0, 40, 20);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
  await page.locator('#thumbnail-modal .btn-paste-thumb').click();
  check('貼り付けボタンで登録', await waitCount(page, uploads, 4), uploads.length);
  await page.waitForFunction(() => document.getElementById('editor-thumb-status').textContent.startsWith('✅'));
  await page.evaluate(() => navigator.clipboard.writeText('文字のみ'));
  await page.locator('#thumbnail-modal .btn-paste-thumb').click();
  await page.waitForTimeout(300);
  check('画像がないクリップボードは登録しない', uploads.length === 4);
  await dispatchFile(page, 'drop', '#thumbnail-modal .modal-title', { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') });
  await dispatchFile(page, 'drop', '#thumbnail-modal .modal-title', { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('x') });
  await page.waitForTimeout(300);
  check('非画像と壊れた画像は登録しない', uploads.length === 4);
  check('指定操作で本文は変わらない', (await page.evaluate(() => window.getLatestContent())) === canvasBefore);
  await page.keyboard.press('Escape');
  check('Escでダイアログを閉じる', (await page.locator('#thumbnail-modal.active').count()) === 0);
  await dispatchFile(page, 'paste', '#editor-thumb-drop', small);
  await page.waitForTimeout(300);
  check('閉じた後の貼り付けは登録しない', uploads.length === 4);

  await page.evaluate(() => {
    document.getElementById('wysiwyg-canvas').innerHTML =
      '<h2>あ</h2><h3>い</h3><h4>う</h4><h2 id="intro">え</h2><h3>お</h3><h2>か</h2><h2></h2>';
    window.autoGenerateHeadingIds();
  });
  const assigned = await page.locator('#wysiwyg-canvas').innerHTML();
  check('ID一括付与が連番', ids(assigned) === 'section1,section1-1,section1-1-1,intro,section2-1,section3', ids(assigned));

  await page.setViewportSize({ width: 400, height: 800 });
  await page.locator('#btn-editor-thumb').click();
  await page.waitForTimeout(500);
  const clipped = await page.locator('.editor-header .deploy-chip').evaluateAll((list) => list.filter((e) => e.getBoundingClientRect().right > window.innerWidth).length);
  check('幅400で反映状況が見切れない', clipped === 0, clipped);
  const fits = await page.evaluate(() => {
    const modal = document.querySelector('#thumbnail-modal .modal');
    return modal.scrollWidth <= modal.clientWidth && modal.getBoundingClientRect().right <= window.innerWidth;
  });
  check('幅400でダイアログがはみ出さない', fits);
  await page.screenshot({ path: path.join(shotDir, 'cms-thumbnail-400.png') });

  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(base);
  await page.locator('#site-header .deploy-chip').first().waitFor();
  await page.screenshot({ path: path.join(shotDir, 'cms-list.png') });
  await page.setViewportSize({ width: 400, height: 800 });
  const wide = await page.evaluate(() => document.getElementById('site-header').scrollWidth > window.innerWidth);
  check('幅400で一覧のヘッダーがはみ出さない', !wide);
  await page.screenshot({ path: path.join(shotDir, 'cms-list-400.png') });
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.evaluate(() => window.openCreateModal());
  await dispatchFile(page, 'drop', '#create-modal #title', large);
  await page.locator('#create-thumb-preview-box').waitFor({ state: 'visible' });
  const preview = () => page.locator('#create-thumb-preview-img').getAttribute('src');
  check('作成画面: 枠外へのドロップ', (await inspect(page, await preview())) === 'data:image/webp 1200x630');
  await dispatchFile(page, 'paste', '#create-modal #title', small);
  await page.waitForFunction(() => document.getElementById('upload-label-text').textContent.includes('300x200'));
  check('作成画面: Ctrl+V', (await inspect(page, await preview())) === 'data:image/webp 300x200');
  await page.screenshot({ path: path.join(shotDir, 'cms-create-modal.png') });
  const kept = await page.evaluate(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['x'], 'a.png', { type: 'image/png' }));
    transfer.setData('text/plain', '文字');
    return document.querySelector('#create-modal #title')
      .dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
  });
  check('作成画面: 文字を含む貼り付けは入力欄を優先', kept === true);
  await page.locator('#title').fill('テスト');
  await page.locator('#slug').fill('thumbnail-test');
  await page.locator('#description').fill('説明');
  await page.locator('#thumbnail-file').setInputFiles(large);
  await page.locator('#btn-submit-create').click();
  check('作成直後の送信でも画像を含む', await waitCount(page, creates, 1)
    && (await inspect(page, creates[0].thumbnailBase64)) === 'data:image/webp 1200x630', creates.length);

  check('画面のスクリプトエラーなし', errors.length === 0, errors.join(' / '));
  await page.close();
}
