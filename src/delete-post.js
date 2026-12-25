// 記事の削除で消すファイルと、残すべき画像・リンク元を求める（公開版・ローカル版で共通）

export const POSTS_META_PATH = 'src/content/astro-posts.ts';
const THUMBNAIL_EXTENSIONS = ['webp', 'png', 'jpg', 'jpeg'];

// 画像やリンクの参照元として中身を調べるファイル
export function isReferenceSource(filePath) {
  return /^src\/.+\.(astro|mdx|md|ts|js|mjs|json|css)$/.test(filePath) || filePath === 'public/_redirects';
}

// その記事だけが使うファイル
function ownedPaths(slug) {
  return new Set([
    `src/articles/${slug}.astro`,
    `src/pages/posts/${slug}.astro`,
    `src/content/migrated-mdx/${slug}.mdx`,
    ...THUMBNAIL_EXTENSIONS.map((ext) => `src/assets/post-thumbnails/${slug}.${ext}`),
  ]);
}

// 一覧ファイルから記事の項目を、行の字下げと改行ごと取り除く
function removeEntry(metaText, range) {
  let start = range.start;
  while (start > 0 && (metaText[start - 1] === ' ' || metaText[start - 1] === '\t')) start--;
  const rest = /^[ \t]*\r?\n/.exec(metaText.slice(range.end));
  return metaText.slice(0, start) + metaText.slice(range.end + (rest ? rest[0].length : 0));
}

/**
 * slug は呼び出し側で形式を検査済みであること。
 * allPaths: サイトの全ファイル（/区切りの相対パス）、sources: isReferenceSource に当たる全ファイルの中身
 */
export function buildDeletion({ slug, allPaths, sources, findEntryRange }) {
  const meta = sources.find((source) => source.path === POSTS_META_PATH);
  if (!meta) return { error: 'astro-posts.ts が見つかりません', status: 404 };
  const range = findEntryRange(meta.text, slug);
  if (!range) return { error: `記事が見つかりません: ${slug}`, status: 404 };
  if (!/^[ \t]*draft:[ \t]*true\b/m.test(meta.text.slice(range.start, range.end))) {
    return { error: '公開中の記事は削除できません。先に非公開にしてください', status: 409 };
  }

  const metaText = removeEntry(meta.text, range);
  const owned = ownedPaths(slug);
  const others = sources
    .filter((source) => !owned.has(source.path))
    .map((source) => (source.path === POSTS_META_PATH ? { path: source.path, text: metaText } : source));

  const files = allPaths.filter((filePath) => owned.has(filePath));
  const keptImages = [];
  for (const filePath of allPaths.filter((p) => p.startsWith(`public/images/posts/${slug}/`))) {
    const url = filePath.slice('public'.length);
    const used = others.some((source) => source.text.includes(url) || source.text.includes(encodeURI(url)));
    (used ? keptImages : files).push(filePath);
  }

  // 画像のパス（/images/posts/<slug>/）は記事へのリンクに数えない
  const link = new RegExp(`(?<!images)/posts/${slug}(?![\\w-])`);
  const linkedFrom = others.filter((source) => link.test(source.text)).map((source) => source.path);

  return { metaText, files, keptImages, linkedFrom };
}
