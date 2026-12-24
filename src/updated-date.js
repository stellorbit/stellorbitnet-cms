// 記事エントリの updatedDate を追加・置換・削除する（空文字は削除）
export function applyUpdatedDate(entry, value) {
  if (value === '') {
    return { entry: entry.replace(/^[ \t]*updatedDate:\s*new Date\(['"][^'"]*['"]\),?[ \t]*\r?\n/m, '') };
  }

  // 値はソースコードに埋め込むため、実在する YYYY-MM-DD だけを通す
  const isRealDate = typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
  if (!isRealDate) return { error: '更新日は YYYY-MM-DD 形式の実在する日付で指定してください' };

  const pubDate = entry.match(/pubDate:\s*new Date\(['"](\d{4}-\d{2}-\d{2})/);
  if (pubDate && value < pubDate[1]) return { error: '更新日は公開日以降の日付にしてください' };

  const field = `updatedDate: new Date("${value}")`;
  const current = /^([ \t]*)updatedDate:\s*new Date\(['"][^'"]*['"]\)/m;
  if (current.test(entry)) {
    return { entry: entry.replace(current, (_, indent) => `${indent}${field}`) };
  }
  if (/^[ \t]*updatedDate:/m.test(entry)) {
    return { error: '更新日の行が想定外の書式のため変更できません' };
  }

  const pubLine = /^([ \t]*)(pubDate:\s*new Date\(['"][^'"]*['"]\)),?/m;
  if (!pubLine.test(entry)) return { error: '公開日の行が見つからないため更新日を追加できません' };
  const eol = entry.includes('\r\n') ? '\r\n' : '\n';
  return { entry: entry.replace(pubLine, (_, indent, pub) => `${indent}${pub},${eol}${indent}${field},`) };
}
