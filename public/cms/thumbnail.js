/* サムネイル画像の WebP 変換と、クリップボードからの指定 */
(function () {
  'use strict';

  // サーバー版の変換（sharp の cover・拡大なし）と同じ仕上がりにする
  const MAX_WIDTH = 1200;
  const MAX_HEIGHT = 630;
  const WEBP_QUALITY = 0.85;

  async function toWebpDataUrl(file) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
    } catch {
      throw new Error('画像を読み込めませんでした（ファイルが壊れている可能性があります）');
    }
    try {
      const scale = Math.min(1, Math.max(MAX_WIDTH / bitmap.width, MAX_HEIGHT / bitmap.height));
      const scaledWidth = bitmap.width * scale;
      const scaledHeight = bitmap.height * scale;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(Math.min(MAX_WIDTH, scaledWidth)));
      canvas.height = Math.max(1, Math.round(Math.min(MAX_HEIGHT, scaledHeight)));
      const context = canvas.getContext('2d');
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, (canvas.width - scaledWidth) / 2, (canvas.height - scaledHeight) / 2, scaledWidth, scaledHeight);
      const dataUrl = canvas.toDataURL('image/webp', WEBP_QUALITY);
      if (!dataUrl.startsWith('data:image/webp')) {
        throw new Error('このブラウザは WebP 変換に対応していません。Edge か Chrome を使用してください');
      }
      return dataUrl;
    } finally {
      bitmap.close();
    }
  }

  function imageFilesFrom(data) {
    return data ? Array.from(data.files).filter((file) => file.type.startsWith('image/')) : [];
  }

  async function readClipboardImage() {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((name) => name.startsWith('image/'));
      if (!type) continue;
      const blob = await item.getType(type);
      return new File([blob], `clipboard.${type.split('/')[1]}`, { type });
    }
    return null;
  }

  /**
   * options.targets: () => 現在開いている指定先（なければ null）。{ button, onFile } を持つ
   * options.notify: (message) => void
   */
  function bindClipboard(options) {
    // 本文エディタの貼り付け処理より先に受け取る
    document.addEventListener('paste', (event) => {
      const target = options.targets();
      if (!target) return;
      const files = imageFilesFrom(event.clipboardData);
      if (files.length === 0) return;
      // Office などは文字と画像を同時にコピーするため、入力欄への文字の貼り付けは妨げない
      const field = event.target instanceof Element && event.target.closest('input, textarea');
      if (field && event.clipboardData.types.includes('text/plain')) return;
      event.preventDefault();
      event.stopPropagation();
      target.onFile(files[0]);
    }, true);

    document.addEventListener('click', async (event) => {
      const button = event.target instanceof Element ? event.target.closest('.btn-paste-thumb') : null;
      if (!button) return;
      const target = options.targets();
      if (!target) return;
      let file = null;
      try {
        file = await readClipboardImage();
      } catch {
        options.notify('⚠️ クリップボードを読み取れませんでした。Ctrl+V で貼り付けてください');
        return;
      }
      if (!file) {
        options.notify('⚠️ クリップボードに画像がありません');
        return;
      }
      target.onFile(file);
    });
  }

  window.CmsThumbnail = { toWebpDataUrl, bindClipboard };
})();
