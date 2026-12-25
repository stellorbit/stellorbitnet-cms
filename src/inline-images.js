// 記事本文に埋め込まれた画像（data URI）を画像ファイルに分ける（公開版・ローカル版で共通）

// Workerの外部通信数の上限を超えないための、1回の保存で分けられる枚数
const MAX_IMAGES_PER_SAVE = 30;
// 属性値の中の > でタグが途切れないように、引用符の中はまとめて読む
const IMG_TAG = /<img\b(?:[^<>"']|"[^"]*"|'[^']*')*>/gi;
const DATA_SRC = /(\ssrc\s*=\s*)(["'])data:image\/[\w.+-]+;base64,([A-Za-z0-9+/=\s]+)\2/i;

function decodeBase64(base64) {
  let binary;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// 拡張子は宣言された形式ではなく中身で決める。対象外の形式や壊れたデータは null
function detectExtension(bytes) {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith('\x89PNG')) return 'png';
  if (head.startsWith('\xff\xd8\xff')) return 'jpg';
  if (head.startsWith('GIF8')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return null;
}

/**
 * slug は呼び出し側で形式を検査済みであること。
 * 戻り値: { content: 置き換え後の本文, images: [{ path: サイト内のパス, base64 }] } または { error }
 */
export async function extractInlineImages(slug, content) {
  const urls = new Map(); // 本文中のbase64文字列 → 画像のURL
  const images = new Map(); // サイト内のパス → base64
  for (const [tag] of content.matchAll(IMG_TAG)) {
    const source = DATA_SRC.exec(tag)?.[3];
    if (!source || urls.has(source)) continue;
    const base64 = source.replace(/\s+/g, '');
    const bytes = decodeBase64(base64);
    const extension = bytes && detectExtension(bytes);
    if (!extension) continue;
    // 名前を中身から決めるため、同じ画像を何度保存しても1つになる
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const hash = Array.from(digest.subarray(0, 8), (value) => value.toString(16).padStart(2, '0')).join('');
    const url = `/images/posts/${slug}/inline-${hash}.${extension}`;
    urls.set(source, url);
    images.set(`public${url}`, base64);
  }

  if (images.size > MAX_IMAGES_PER_SAVE) {
    return { error: `埋め込み画像が${images.size}枚あります。1回の保存で分けられるのは${MAX_IMAGES_PER_SAVE}枚までです。画像を減らして保存してください` };
  }
  const next = content.replace(IMG_TAG, (tag) => tag.replace(DATA_SRC, (match, prefix, quote, source) => (
    urls.has(source) ? `${prefix}${quote}${urls.get(source)}${quote}` : match
  )));
  return { content: next, images: Array.from(images, ([path, base64]) => ({ path, base64 })) };
}
