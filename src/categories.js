// カテゴリの親子関係（子の名前 → 親の名前）の検証と保存形式（公開版・ローカル版で共通）

export const CATEGORIES_PATH = 'src/content/categories.json';
const MAX_NAME_LENGTH = 50;
const MAX_ENTRIES = 200;

// サイト側 src/lib/taxonomy.ts の toTermSlug と同じ変換。URLが同じになる名前は同じカテゴリとして扱う
export function toTermSlug(name) {
  return name
    .trim()
    .toLowerCase()
    .replace(/[\\/?#%:*"<>|\s]+/g, '-')
    .replace(/^\.+/, '');
}

export function parseCategoryParents(text) {
  if (!text) return {};
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
}

export function validateCategoryParents(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { error: 'カテゴリの指定形式が不正です' };
  const entries = Object.entries(input);
  if (entries.length > MAX_ENTRIES) return { error: `親子の指定は${MAX_ENTRIES}件までです` };

  const pairs = [];
  const childSlugs = new Set();
  for (const [rawChild, rawParent] of entries) {
    if (typeof rawParent !== 'string') return { error: 'カテゴリの指定形式が不正です' };
    const child = rawChild.trim();
    const parent = rawParent.trim();
    for (const name of [child, parent]) {
      // 記事のカテゴリ欄はカンマ区切りのため、名前にカンマは使えない
      if (!toTermSlug(name) || name.length > MAX_NAME_LENGTH || /[,\u0000-\u001f]/.test(name)) {
        return { error: `カテゴリ名が不正です（${MAX_NAME_LENGTH}文字まで、カンマ不可）: ${name.slice(0, MAX_NAME_LENGTH)}` };
      }
    }
    if (toTermSlug(child) === toTermSlug(parent)) return { error: `「${child}」を自分自身の親にはできません` };
    if (childSlugs.has(toTermSlug(child))) return { error: `「${child}」が重複しています` };
    childSlugs.add(toTermSlug(child));
    pairs.push([child, parent]);
  }

  for (const [, parent] of pairs) {
    if (childSlugs.has(toTermSlug(parent))) return { error: `「${parent}」は子カテゴリのため親にできません（階層は2段まで）` };
  }
  pairs.sort(([a], [b]) => a.localeCompare(b, 'ja'));
  return { parents: Object.fromEntries(pairs) };
}

export function serializeCategoryParents(parents) {
  return `${JSON.stringify(parents, null, 2)}\n`;
}
