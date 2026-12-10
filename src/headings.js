/**
 * 記事本文の見出し処理。
 * extractHeadings / formatHeadings / replaceHeadings の出力は、サイト側の
 * ビルド前同期（scripts/sync-astro-post-headings.mjs）と一致させること。
 */

function decodeEntities(value) {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x26;/g, '&');
}

// 見出し ID 用の平文。タグを除き、空白系と数値の文字参照を実際の文字に戻す
function headingPlainText(inner) {
  const withoutTags = inner.replace(/<[^>]+>/g, '');
  const decoded = withoutTags
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(x[0-9a-fA-F]+|\d+);/g, (match, code) => {
      const point = code.startsWith('x') ? parseInt(code.slice(1), 16) : Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : match;
    });
  return decodeEntities(decoded).trim();
}

/**
 * 見出し ID の連番。画面の「ID一括付与」（autoGenerateHeadingIds）と同じ規則。
 * h1・h2 は section1、h3 は section1-1、h4 は section1-1-1。
 * 文書順に next を呼ぶ。existingId があればその位置を取り込み、なければ未使用の ID を返す。
 */
function createSectionNumberer(usedIds) {
  const path = [];

  return (depth, existingId) => {
    const level = Math.max(1, depth - 1);
    while (path.length < level - 1) path.push(1);
    path.length = level;

    if (existingId !== null) {
      const numbers = /^section(\d+(?:-\d+)*)$/.exec(existingId)?.[1].split('-').map(Number);
      if (numbers?.length === level) path.splice(0, level, ...numbers);
      else path[level - 1] = (path[level - 1] ?? 0) + 1;
      return existingId;
    }

    let number = path[level - 1] ?? 0;
    let id;
    do {
      number += 1;
      path[level - 1] = number;
      id = `section${path.join('-')}`;
    } while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };
}

/**
 * id のない h2・h3 に連番の id を付与する。
 * 既存の id、HTML コメント内、文字のない見出しは変更しない。
 */
export function assignHeadingIds(article) {
  const usedIds = new Set(
    [...article.matchAll(/\sid\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(
      (match) => match[1] ?? match[2]
    )
  );
  const numberFor = createSectionNumberer(usedIds);

  return article.replace(
    /<!--[\s\S]*?-->|<h([23])(?=[\s/>])([^>]*)>([\s\S]*?)<\/h\1>/g,
    (match, depth, attrs, inner) => {
      if (!depth) return match;

      const cleanedAttrs = attrs.replace(/\s+id\s*=\s*(?:"\s*"|'\s*')/g, '');
      const existing = /(?:^|\s)id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/.exec(cleanedAttrs);
      if (existing) {
        numberFor(Number(depth), existing[1] ?? existing[2] ?? existing[3]);
        return match;
      }

      if (!headingPlainText(inner)) return match;

      const id = numberFor(Number(depth), null);
      return `<h${depth} id="${id}"${cleanedAttrs}>${inner}</h${depth}>`;
    }
  );
}

export function extractHeadings(article) {
  return [...article.matchAll(/<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/g)].flatMap(
    (match) => {
      const depth = Number(match[1]);
      const attrs = match[2];
      const inner = match[3];
      const idMatch = attrs.match(/\bid="([^"]+)"/);
      if (!idMatch) return [];

      return [
        {
          depth,
          slug: idMatch[1],
          text: decodeEntities(
            inner
              .replace(/<[^>]+>/g, '')
              .replace(/\s+/g, ' ')
              .trim()
          ),
        },
      ];
    }
  );
}

export function formatHeadings(headings, indent = '      ') {
  if (headings.length === 0) {
    return `${indent}headings: [],`;
  }

  const itemIndent = `${indent}  `;
  return `${indent}headings: [
${headings
  .map(
    (heading) =>
      `${itemIndent}{ depth: ${heading.depth}, slug: ${JSON.stringify(heading.slug)}, text: ${JSON.stringify(heading.text)} }`
  )
  .join(',\n')}
${indent}],`;
}

export function replaceHeadings(entry, headings) {
  const slugLineMatch = entry.match(/^[ \t]*slug:/m);
  const baseIndent = slugLineMatch
    ? slugLineMatch[0].match(/^[ \t]*/)[0]
    : '      ';
  const replacement = formatHeadings(headings, baseIndent);

  const headingsBlock = /^[ \t]*headings:\s*\[(?:\],?|[\s\S]*?^[ \t]*\],?)/m;
  if (headingsBlock.test(entry)) {
    // 関数指定にして、見出し文内の $ が置換パターンとして解釈されるのを防ぐ
    return entry.replace(headingsBlock, () => replacement);
  }

  const closingBraceIndex = entry.lastIndexOf('}');
  if (closingBraceIndex < 0) {
    throw new Error('Could not find entry end.');
  }

  return `${entry.slice(0, closingBraceIndex)}  ${replacement}\n${entry.slice(closingBraceIndex)}`;
}
