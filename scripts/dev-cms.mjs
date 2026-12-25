import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, exec } from 'node:child_process';
import { promisify } from 'node:util';
import sharp from 'sharp';
import { extractProse, replaceProse } from '../src/page-prose.js';
import { fetchDeployStatus } from '../src/deploy-status.js';
import { applyUpdatedDate } from '../src/updated-date.js';
import { extractInlineImages } from '../src/inline-images.js';
import { CATEGORIES_PATH, parseCategoryParents, serializeCategoryParents, validateCategoryParents } from '../src/categories.js';
import { PROFILE_PATH, parseProfile, serializeProfile, validateProfile } from '../src/profile.js';
import { POSTS_META_PATH, buildDeletion, isReferenceSource } from '../src/delete-post.js';

const execFileAsync = promisify(execFile);
const execAsync = promisify(exec);

// 自動的に.envをロード (Node 20.12+)
try {
  process.loadEnvFile?.();
} catch {
  // .envが存在しない場合は無視
}

const cmsRoot = path.resolve(import.meta.dirname, '..');
const DEFAULT_SITE_ROOT = path.resolve(cmsRoot, '../Website-Stellorbit');
const siteRoot = process.env.WEBSITE_ROOT ? path.resolve(process.env.WEBSITE_ROOT) : DEFAULT_SITE_ROOT;
const DEFAULT_PORT = Number(process.env.CMS_PORT) || 8322;
const META_PATH = path.join(siteRoot, 'src', 'content', 'astro-posts.ts');
const HTML_PATH = path.join(cmsRoot, 'scripts', 'dev-cms.html');
const THUMBNAIL_DIR = path.join(siteRoot, 'src', 'assets', 'post-thumbnails');
const ARTICLES_DIR = path.join(siteRoot, 'src', 'articles');
const PUBLIC_IMAGES_DIR = path.join(siteRoot, 'public', 'images', 'posts');
// 画面から読み込むスクリプト（この一覧以外は配信しない）
const CMS_SCRIPTS = new Set(['/cms/content.js', '/cms/paste.js', '/cms/blocks.js', '/cms/block-edit.js', '/cms/thumbnail.js', '/cms/manage.js']);
// slug はファイル名やコマンド引数に使うため、形式を固定する
const SAFE_SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const SLUG_ROUTES = new Set([
  '/api/posts/article-content',
  '/api/posts/save-article-content',
  '/api/posts/upload-article-image',
  '/api/posts/create',
  '/api/posts/upload-thumbnail',
  '/api/posts/update-meta',
  '/api/posts/toggle-ai',
  '/api/posts/toggle-draft',
  '/api/posts/delete-plan',
  '/api/posts/delete',
  '/api/posts/open',
  '/api/pages/content',
  '/api/pages/save',
]);

// このCMS宛てで、CMS自身の画面からの要求だけを通す（他サイトからのAPI呼び出しは拒否）
function isTrustedRequest(req, port) {
  const hosts = [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
  // Hostの検査で、外部ドメインを127.0.0.1に向ける攻撃（DNSリバインディング）を防ぐ
  if (!hosts.includes(req.headers.host)) return false;
  const { origin } = req.headers;
  if (origin !== undefined) {
    return hosts.some((host) => origin === `http://${host}`);
  }
  // Originを送らない別サイトからの読み込み（画像タグなど）はAPIに通さない
  return !(req.headers['sec-fetch-site'] === 'cross-site' && req.url.startsWith('/api/'));
}


// Helper to open file in editor
async function openInEditor(filePath) {
  const absolutePath = path.resolve(filePath);
  const normalizedPath = absolutePath.replace(/\\/g, '/');
  
  try {
    if (process.platform === 'win32') {
      await execAsync(`code "${absolutePath}"`);
      return { success: true, method: 'code', path: absolutePath };
    }
  } catch {
    // Ignore
  }
  
  return { 
    success: true, 
    path: absolutePath, 
    vscodeUrl: `vscode://file/${normalizedPath}` 
  };
}



// Check if thumbnail image file exists for a slug
async function hasThumbnailFile(slug) {
  const extensions = ['.webp', '.png', '.jpg', '.jpeg'];
  for (const ext of extensions) {
    try {
      await fs.access(path.join(THUMBNAIL_DIR, `${slug}${ext}`));
      return `${slug}${ext}`;
    } catch {
      // Ignore
    }
  }
  return null;
}

// Parse posts from astro-posts.ts
async function getPosts() {
  try {
    const metaText = await fs.readFile(META_PATH, 'utf8');
    const posts = [];
    
    const slugMatches = [...metaText.matchAll(/\{\s*slug:\s*['"]([^'"]+)['"]/g)];
    
    for (let i = 0; i < slugMatches.length; i++) {
      const currentMatch = slugMatches[i];
      const slug = currentMatch[1];
      const startPos = currentMatch.index;
      
      const nextMatch = slugMatches[i + 1];
      const endPos = nextMatch ? nextMatch.index : metaText.lastIndexOf('];');
      const entryText = metaText.slice(startPos, endPos);
      
      const titleMatch = entryText.match(/title:\s*['"]([\s\S]*?)['"],\r?\n/);
      const descMatch = entryText.match(/description:\s*['"]([\s\S]*?)['"],\r?\n/);
      const pubDateMatch = entryText.match(/pubDate:\s*new Date\(['"]([^'"]+)['"]\)/);
      const updatedDateMatch = entryText.match(/updatedDate:\s*new Date\(['"]([^'"]+)['"]\)/);
      const tagsMatch = entryText.match(/tags:\s*\[([\s\S]*?)\]/);
      const catMatch = entryText.match(/categories:\s*\[([\s\S]*?)\]/);
      const draftMatch = entryText.match(/draft:\s*true/);
      const aiMatch = entryText.match(/isAiGenerated:\s*true/);
      
      const parseList = (str) => {
        if (!str) return [];
        return str.split(',')
          .map(s => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
      };

      const thumbFile = await hasThumbnailFile(slug);

      posts.push({
        slug: String(slug || ''),
        title: titleMatch ? titleMatch[1] : String(slug || ''),
        description: descMatch ? descMatch[1] : '',
        pubDate: pubDateMatch ? pubDateMatch[1] : '',
        updatedDate: updatedDateMatch ? updatedDateMatch[1] : '',
        tags: tagsMatch ? parseList(tagsMatch[1]) : [],
        categories: catMatch ? parseList(catMatch[1]) : [],
        draft: Boolean(draftMatch),
        isAiGenerated: Boolean(aiMatch),
        hasThumbnail: Boolean(thumbFile),
        thumbnailFile: thumbFile,
      });
    }
    
    posts.sort((a, b) => {
      const dateA = a.pubDate ? new Date(a.pubDate).getTime() : 0;
      const dateB = b.pubDate ? new Date(b.pubDate).getTime() : 0;
      return dateB - dateA;
    });

    return posts;
  } catch (err) {
    console.error('Error reading posts:', err);
    return [];
  }
}

// 削除の確認に使う、サイト内のファイル一覧（siteRoot からの /区切り）
async function listSiteFiles(dir) {
  let entries;
  try {
    entries = await fs.readdir(path.join(siteRoot, dir), { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const nested = await Promise.all(entries.map((entry) => {
    const relative = `${dir}/${entry.name}`;
    return entry.isDirectory() ? listSiteFiles(relative) : [relative];
  }));
  return nested.flat();
}

async function planPostDeletion(slug) {
  const allPaths = [...await listSiteFiles('src'), ...await listSiteFiles('public')];
  const sources = await Promise.all(allPaths.filter(isReferenceSource).map(async (filePath) => (
    { path: filePath, text: await fs.readFile(path.join(siteRoot, filePath), 'utf8') }
  )));
  return buildDeletion({ slug, allPaths, sources, findEntryRange });
}

async function readSiteText(filePath) {
  try {
    return await fs.readFile(path.join(siteRoot, filePath), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// Find range of a specific entry in astro-posts.ts
function findEntryRange(source, slug) {
  const escapeRegExp = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const slugRegex = new RegExp(`\\{\\s*slug:\\s*['"]${escapeRegExp(slug)}['"]`);
  const slugMatch = slugRegex.exec(source);
  if (!slugMatch) return null;

  const start = slugMatch.index;
  let depth = 0;
  let inString = false;
  let quoteChar = '';
  let escaped = false;

  for (let i = start; i < source.length; i++) {
    const ch = source[i];
    if (inString) {
      if (escaped) { escaped = false; continue; }
      if (ch === '\\') { escaped = true; continue; }
      if (ch === quoteChar) { inString = false; quoteChar = ''; }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quoteChar = ch;
      continue;
    }
    if (ch === '{') depth++;
    if (ch === '}') {
      depth--;
      if (depth === 0) {
        let end = i + 1;
        while (/\s/.test(source[end] ?? '')) end++;
        if (source[end] === ',') end++;
        return { start, end };
      }
    }
  }
  return null;
}

// Toggle draft status
async function toggleDraft(slug) {
  const metaText = await fs.readFile(META_PATH, 'utf8');
  const range = findEntryRange(metaText, slug);
  if (!range) throw new Error(`Post entry for "${slug}" not found.`);

  let entry = metaText.slice(range.start, range.end);
  if (/draft:\s*true/.test(entry)) {
    entry = entry.replace(/\r?\n[ \t]*draft:\s*true,?/, '');
  } else {
    if (/categories:/.test(entry)) {
      entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tdraft: true,`);
    } else {
      entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tdraft: true,`);
    }
  }

  const updatedMetaText = metaText.slice(0, range.start) + entry + metaText.slice(range.end);
  await fs.writeFile(META_PATH, updatedMetaText, 'utf8');
}

// Toggle AI Generated status
async function toggleAiGenerated(slug) {
  const metaText = await fs.readFile(META_PATH, 'utf8');
  const range = findEntryRange(metaText, slug);
  if (!range) throw new Error(`Post entry for "${slug}" not found.`);

  let entry = metaText.slice(range.start, range.end);
  let newStatus = false;
  if (/isAiGenerated:\s*true/.test(entry)) {
    entry = entry.replace(/\r?\n[ \t]*isAiGenerated:\s*true,?\r?/, '');
    newStatus = false;
  } else {
    if (/categories:/.test(entry)) {
      entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
    } else {
      entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
    }
    newStatus = true;
  }

  const updatedMetaText = metaText.slice(0, range.start) + entry + metaText.slice(range.end);
  await fs.writeFile(META_PATH, updatedMetaText, 'utf8');
  return newStatus;
}

// Update metadata in astro-posts.ts
async function updatePostMeta(slug, newData) {
  const metaText = await fs.readFile(META_PATH, 'utf8');
  const range = findEntryRange(metaText, slug);
  if (!range) throw new Error(`Post entry for "${slug}" not found.`);

  let entry = metaText.slice(range.start, range.end);

  if (newData.title !== undefined) {
    entry = entry.replace(/title:\s*['"]([\s\S]*?)['"],/, `title: ${JSON.stringify(newData.title)},`);
  }
  if (newData.description !== undefined) {
    entry = entry.replace(/description:\s*['"]([\s\S]*?)['"],/, `description: ${JSON.stringify(newData.description)},`);
  }
  if (newData.date !== undefined) {
    entry = entry.replace(/pubDate:\s*new Date\(['"]([^'"]+)['"]\)/, `pubDate: new Date(${JSON.stringify(newData.date)})`);
  }
  // 公開日の置換後に処理し、今回指定された公開日と比較する
  if (newData.updatedDate !== undefined) {
    const updated = applyUpdatedDate(entry, newData.updatedDate);
    if (updated.error) throw Object.assign(new Error(updated.error), { status: 400 });
    entry = updated.entry;
  }
  if (newData.tags !== undefined) {
    const tagArr = Array.isArray(newData.tags) ? newData.tags : newData.tags.split(',').map(t=>t.trim()).filter(Boolean);
    entry = entry.replace(/tags:\s*\[([\s\S]*?)\]/, `tags: ${JSON.stringify(tagArr)}`);
  }
  if (newData.categories !== undefined) {
    const catArr = Array.isArray(newData.categories) ? newData.categories : newData.categories.split(',').map(c=>c.trim()).filter(Boolean);
    entry = entry.replace(/categories:\s*\[([\s\S]*?)\]/, `categories: ${JSON.stringify(catArr)}`);
  }
  if (newData.draft !== undefined) {
    const isDraft = Boolean(newData.draft);
    const hasDraft = /draft:\s*true/.test(entry);
    if (isDraft && !hasDraft) {
      if (/categories:/.test(entry)) {
        entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tdraft: true,`);
      } else {
        entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tdraft: true,`);
      }
    } else if (!isDraft && hasDraft) {
      entry = entry.replace(/\r?\n[ \t]*draft:\s*true,?\r?/, '');
    }
  }
  if (newData.isAiGenerated !== undefined) {
    const hasAi = /isAiGenerated:\s*true/.test(entry);
    if (newData.isAiGenerated && !hasAi) {
      if (/categories:/.test(entry)) {
        entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
      } else {
        entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
      }
    } else if (!newData.isAiGenerated && hasAi) {
      entry = entry.replace(/\r?\n[ \t]*isAiGenerated:\s*true,?\r?/, '');
    }
  }

  const updatedMetaText = metaText.slice(0, range.start) + entry + metaText.slice(range.end);
  await fs.writeFile(META_PATH, updatedMetaText, 'utf8');
}

// Enable thumbnail in src/pages/posts/<slug>.astro
async function ensureThumbnailInPage(slug) {
  const pagePath = path.join(siteRoot, 'src', 'pages', 'posts', `${slug}.astro`);
  try {
    let pageContent = await fs.readFile(pagePath, 'utf8');
    if (!pageContent.includes('import thumbnail from')) {
      pageContent = pageContent.replace(
        `import ArticleBody from '../../articles/${slug}.astro';`,
        `import ArticleBody from '../../articles/${slug}.astro';\nimport thumbnail from '../../assets/post-thumbnails/${slug}.webp';`
      );
      pageContent = pageContent.replace(
        `<BlogPost`,
        `<BlogPost\n\theroImage={thumbnail}`
      );
      await fs.writeFile(pagePath, pageContent, 'utf8');
    }
  } catch (e) {
    console.error(`Could not update page template for ${slug}:`, e);
  }
}

// Upload & process thumbnail
async function processThumbnailUpload(slug, base64Data) {
  await fs.mkdir(THUMBNAIL_DIR, { recursive: true });
  const buffer = Buffer.from(base64Data.replace(/^data:image\/\w+;base64,/, ''), 'base64');
  const targetPath = path.join(THUMBNAIL_DIR, `${slug}.webp`);
  
  await sharp(buffer)
    .resize(1200, 630, { fit: 'cover', withoutEnlargement: true })
    .webp({ quality: 85 })
    .toFile(targetPath);
    
  await ensureThumbnailInPage(slug);
  return `${slug}.webp`;
}

// Upload & process article inline image to public/images/posts/<slug>/<name>.webp
async function processArticleImageUpload(slug, base64Data, filename) {
  const targetDir = path.join(PUBLIC_IMAGES_DIR, slug);
  await fs.mkdir(targetDir, { recursive: true });
  
  const buffer = Buffer.from(base64Data.replace(/^data:image\/\w+;base64,/, ''), 'base64');
  
  const cleanName = (filename || 'image').replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
  const timestamp = Date.now().toString().slice(-6);
  const finalFilename = `${cleanName}-${timestamp}.webp`;
  const targetPath = path.join(targetDir, finalFilename);

  await sharp(buffer)
    .resize(1600, 1200, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 85 })
    .toFile(targetPath);

  const publicUrl = `/images/posts/${slug}/${finalFilename}`;
  return { filename: finalFilename, publicUrl };
}

// OGP Metadata Fetcher for Link Cards
async function fetchOgpData(rawUrl) {
  let targetUrl;
  try {
    targetUrl = new URL(rawUrl);
  } catch {
    throw new Error('無効なURL形式です。');
  }

  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    throw new Error('HTTPまたはHTTPSプロトコルのみサポートしています。');
  }

  // SSRF対策: 全角数字や非標準IP、ローカルおよび内部IPへのアクセス抑止 (CVE-2026-105483 / CVE-2026-106072 対策)
  const host = targetUrl.hostname.toLowerCase();

  // 1. 全角数字のチェック (CVE-2026-105483)
  if (/[\uFF10-\uFF19]/.test(host)) {
    throw new Error('無効なホスト名形式です。');
  }

  // 2. ローカル・内部ドメイン
  if (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new Error('内部アドレスへのアクセスは禁止されています。');
  }

  // 3. IPv4 プライベート・ループバック・非標準形式 (0x, 0177, 10.x, 172.16-31.x, 192.168.x, 169.254.x, 0.0.0.0等)
  if (/^(127\.|10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.|169\.254\.|0\.|0x|0[0-7]+)/i.test(host)) {
    throw new Error('内部アドレスへのアクセスは禁止されています。');
  }

  // 4. IPv6 プライベート (fc/fd, fe80, ::ffff:等)
  if (host.startsWith('[') || host.includes(':')) {
    const cleanIpv6 = host.replace(/[\[\]]/g, '');
    if (/^(::1|fc|fd|fe80|::ffff:)/i.test(cleanIpv6)) {
      throw new Error('内部アドレスへのアクセスは禁止されています。');
    }
  }

  // CVE-2026-111497 (Brotli RCE) 対策:
  // Accept-Encoding から 'br' (Brotli) を除外し、Brotliデコーダーのトリガーを完全に防止
  const response = await fetch(targetUrl.href, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
      'Accept-Encoding': 'gzip, deflate'
    },
    signal: AbortSignal.timeout(6000),
    redirect: 'follow'
  });

  if (!response.ok) {
    throw new Error(`サイトからの応答エラー (ステータス: ${response.status})`);
  }

  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
    return {
      url: targetUrl.href,
      title: targetUrl.hostname,
      description: '',
      image: '',
      siteName: targetUrl.hostname,
      domain: targetUrl.hostname
    };
  }

  // メモリ保護のため先頭256KBのみ取得
  const reader = response.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  const MAX_BYTES = 256 * 1024;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalBytes += value.length;
    if (totalBytes >= MAX_BYTES) {
      await reader.cancel();
      break;
    }
  }

  const buffer = Buffer.concat(chunks);
  const charsetMatch = contentType.match(/charset=([^;]+)/i) || buffer.toString('ascii').match(/<meta[^>]+charset=['"]?([^'"/>\s]+)/i);
  const encoding = charsetMatch ? charsetMatch[1].trim().toLowerCase() : 'utf-8';
  let html = '';
  try {
    const decoder = new TextDecoder(encoding);
    html = decoder.decode(buffer);
  } catch {
    html = buffer.toString('utf8');
  }

  const getMeta = (propertyOrName) => {
    const escaped = propertyOrName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`<meta[^>]+(?:property|name)=['"]${escaped}['"][^>]+content=['"]([\\s\\S]*?)['"]`, 'i');
    const match = html.match(regex);
    if (match) return match[1].trim();
    const regexRev = new RegExp(`<meta[^>]+content=['"]([\\s\\S]*?)['"][^>]+(?:property|name)=['"]${escaped}['"]`, 'i');
    const matchRev = html.match(regexRev);
    return matchRev ? matchRev[1].trim() : '';
  };

  const decodeHtmlEntities = (str) => {
    return str
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&#x26;/g, '&')
      .replace(/&#x27;/g, "'");
  };

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const rawTitle = getMeta('og:title') || (titleMatch ? titleMatch[1].trim() : '') || targetUrl.hostname;
  const rawDesc = getMeta('og:description') || getMeta('description') || '';
  let rawImg = getMeta('og:image') || '';
  const siteName = getMeta('og:site_name') || targetUrl.hostname;

  if (rawImg && !rawImg.startsWith('http://') && !rawImg.startsWith('https://')) {
    try {
      rawImg = new URL(rawImg, targetUrl.href).href;
    } catch {
      rawImg = '';
    }
  }

  return {
    url: targetUrl.href,
    title: decodeHtmlEntities(rawTitle),
    description: decodeHtmlEntities(rawDesc),
    image: rawImg,
    siteName: decodeHtmlEntities(siteName),
    domain: targetUrl.hostname
  };
}


// =========================================================
// Phase 3: Media Asset Scanner & Management Helpers
// =========================================================
async function getMediaAssets(filterSlug = null) {
  const images = [];
  const publicImagesDir = path.join(siteRoot, 'public', 'images');
  
  // 1. Scan articles to build reference map
  const usedImagesMap = new Map(); // urlPath => Set of slugs
  const articlesDir = path.join(siteRoot, 'src', 'articles');
  try {
    const articleFiles = await fs.readdir(articlesDir);
    for (const file of articleFiles) {
      if (file.endsWith('.astro')) {
        const slug = file.replace(/\.astro$/, '');
        const content = await fs.readFile(path.join(articlesDir, file), 'utf8');
        // Match both HTML src="/images/..." and Markdown ![](/images/...)
        const matches = content.matchAll(/(?:src=["']|!\[.*?\]\()(?<path>\/images\/[^"')\s]+)/g);
        for (const m of matches) {
          const imgPath = m.groups.path;
          if (!usedImagesMap.has(imgPath)) {
            usedImagesMap.set(imgPath, new Set());
          }
          usedImagesMap.get(imgPath).add(slug);
        }
      }
    }
  } catch (e) {
    console.error('Error scanning articles for image references:', e);
  }

  // 2. Scan public/images directory recursively
  async function scanDir(currentDir, relativePrefix = '/images') {
    try {
      const entries = await fs.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        const urlPath = `${relativePrefix}/${entry.name}`;
        if (entry.isDirectory()) {
          await scanDir(fullPath, urlPath);
        } else if (entry.isFile() && /\.(webp|png|jpg|jpeg|gif|svg|avif)$/i.test(entry.name)) {
          const stat = await fs.stat(fullPath);
          let itemSlug = null;
          const postsMatch = urlPath.match(/^\/images\/posts\/([^/]+)\//);
          if (postsMatch) {
            itemSlug = postsMatch[1];
          }

          if (filterSlug && itemSlug !== filterSlug) {
            continue;
          }

          const usedBy = usedImagesMap.has(urlPath) ? Array.from(usedImagesMap.get(urlPath)) : [];

          images.push({
            filename: entry.name,
            url: urlPath,
            slug: itemSlug,
            size: stat.size,
            mtime: stat.mtime.toISOString(),
            usedBy,
            isUnused: usedBy.length === 0
          });
        }
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  await scanDir(publicImagesDir, '/images');

  // Sort by mtime desc
  images.sort((a, b) => new Date(b.mtime) - new Date(a.mtime));

  const totalSize = images.reduce((sum, img) => sum + img.size, 0);
  const unusedCount = images.filter(img => img.isUnused).length;

  return {
    images,
    totalCount: images.length,
    totalSize,
    unusedCount
  };
}

async function deleteMediaAsset(relativeUrl) {
  const decodedPath = decodeURIComponent(relativeUrl);
  if (!decodedPath.startsWith('/images/')) {
    throw new Error('不正な画像パスです');
  }
  
  // 拡張子制限（画像ファイルのみ許可）
  if (!/\.(webp|png|jpg|jpeg|gif|svg|avif)$/i.test(decodedPath)) {
    throw new Error('削除対象は画像ファイルのみに限定されています');
  }

  const publicImagesRoot = path.resolve(siteRoot, 'public', 'images');
  const diskPath = path.resolve(publicImagesRoot, decodedPath.replace(/^\/images\/?/, ''));

  // パストラバーサル防止チェック
  if (!diskPath.startsWith(publicImagesRoot + path.sep)) {
    throw new Error('許可されていないパスへのアクセスです');
  }

  await fs.unlink(diskPath);
  return { success: true, deletedPath: relativeUrl };
}


// --- Astro Page Meta Parser & Updater ---
function parseAstroPageMeta(filename, fileContent) {
  const slug = filename.replace(/\.astro$/, '');
  let title = '';
  let description = '';
  let eyebrow = '';
  let isRedirect = false;

  // 1. frontmatter
  const fmMatch = fileContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    const fm = fmMatch[1];
    const titleMatch = fm.match(/title\s*[:=]\s*['"`](.*?)['"`]/);
    if (titleMatch) title = titleMatch[1];
    const descMatch = fm.match(/description\s*[:=]\s*['"`](.*?)['"`]/);
    if (descMatch) description = descMatch[1];
    const eyebrowMatch = fm.match(/eyebrow\s*[:=]\s*['"`](.*?)['"`]/);
    if (eyebrowMatch) eyebrow = eyebrowMatch[1];
    if (fm.includes('return Astro.redirect(') || fm.includes('Astro.redirect(')) isRedirect = true;
  }

  // 2. BaseLayout props
  if (!title) {
    const blTitleMatch = fileContent.match(/<BaseLayout[^>]*\btitle=["']([^"']*)["']/i);
    if (blTitleMatch) title = blTitleMatch[1];
  }
  if (!description) {
    const blDescMatch = fileContent.match(/<BaseLayout[^>]*\bdescription=["']([^"']*)["']/i);
    if (blDescMatch) description = blDescMatch[1];
  }

  // 3. Fallbacks from HTML body
  if (!eyebrow) {
    const ebMatch = fileContent.match(/<p[^>]*class=["'][^"']*eyebrow[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
    if (ebMatch) eyebrow = ebMatch[1].replace(/<[^>]+>/g, '').trim();
  }
  if (!title) {
    const h1Match = fileContent.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1Match) title = h1Match[1].replace(/<[^>]+>/g, '').trim();
  }
  if (!description) {
    const leadMatch = fileContent.match(/<p[^>]*class=["'][^"']*page-lead[^"']*["'][^>]*>([\s\S]*?)<\/p>/i);
    if (leadMatch) description = leadMatch[1].replace(/<[^>]+>/g, '').trim();
  }

  const hasProse = /<div[^>]*class=["'][^"']*prose[^"']*["'][^>]*>/i.test(fileContent);

  if (!title) title = slug;

  return {
    slug,
    filename,
    title,
    eyebrow,
    description,
    path: `src/pages/${filename}`,
    url: slug === 'index' ? '/' : `/${slug}`,
    isRedirect,
    hasProse
  };
}

function updateAstroPageTitle(raw, newTitle) {
  let updated = raw;
  if (/<BaseLayout[^>]*\btitle=["'][^"']*["']/i.test(updated)) {
    updated = updated.replace(/(<BaseLayout[^>]*\btitle=["'])([^"']*)(["'])/i, `$1${newTitle}$3`);
  }
  const fmMatch = updated.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    let fm = fmMatch[1];
    if (/(title\s*[:=]\s*['"`])(.*)(['"`])/.test(fm)) {
      fm = fm.replace(/(title\s*[:=]\s*['"`])(.*)(['"`])/, `$1${newTitle}$3`);
      updated = updated.replace(/^---\r?\n([\s\S]*?)\r?\n---/, `---\n${fm}\n---`);
    }
  }
  if (/<h1[^>]*>([\s\S]*?)<\/h1>/i.test(updated)) {
    updated = updated.replace(/(<h1[^>]*>)([\s\S]*?)(<\/h1>)/i, `$1${newTitle}$3`);
  }
  return updated;
}

// Request Handler
const server = http.createServer(async (req, res) => {
  if (!isTrustedRequest(req, server.address().port)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  const method = req.method;

  const sendJSON = (data, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  };

  let bodyPromise = null;
  const getBody = () => {
    bodyPromise ??= new Promise((resolve, reject) => {
      // 分割受信の境目で日本語が壊れないよう、結合してから文字列化する
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        try {
          const data = Buffer.concat(chunks).toString('utf8');
          resolve(data ? JSON.parse(data) : {});
        } catch (e) {
          reject(e);
        }
      });
    });
    return bodyPromise;
  };

  if (SLUG_ROUTES.has(url.pathname)) {
    let slug = url.searchParams.get('slug');
    if (method === 'POST') slug = (await getBody().catch(() => null))?.slug;
    if (typeof slug !== 'string' || !SAFE_SLUG.test(slug)) {
      return sendJSON({ error: 'Missing or invalid slug' }, 400);
    }
  }

  if (method === 'GET' && CMS_SCRIPTS.has(url.pathname)) {
    try {
      const script = await fs.readFile(path.join(cmsRoot, 'public', url.pathname.slice(1)), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(script);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Script Not Found');
    }
  }

  // Health check API
  if (method === 'GET' && url.pathname === '/api/health') {
    return sendJSON({
      status: 'ok',
      cmsPort: Number(process.env.CMS_PORT) || 8322,
      uptime: process.uptime()
    });
  }

  if (method === 'GET' && (url.pathname === '/' || url.pathname === '/editor')) {
    try {
      const html = await fs.readFile(HTML_PATH, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      return res.end('HTML Template missing');
    }
  }

  if (method === 'GET' && url.pathname === '/api/deploy-status') {
    return sendJSON({ targets: await fetchDeployStatus(process.env) });
  }

  // OGP fetch API for Link Cards
  if (method === 'GET' && url.pathname === '/api/ogp') {
    const targetUrl = url.searchParams.get('url');
    if (!targetUrl) return sendJSON({ error: 'URLパラメータが必要です' }, 400);

    try {
      const data = await fetchOgpData(targetUrl);
      return sendJSON(data);
    } catch (err) {
      try {
        const u = new URL(targetUrl);
        return sendJSON({
          url: u.href,
          title: u.hostname,
          description: '',
          image: '',
          siteName: u.hostname,
          domain: u.hostname
        });
      } catch {
        return sendJSON({ error: err.message }, 400);
      }
    }
  }

  // Serve thumbnails
  if (method === 'GET' && url.pathname.startsWith('/api/thumbnails/')) {
    const filename = url.pathname.replace('/api/thumbnails/', '');
    const filepath = path.join(THUMBNAIL_DIR, filename);
    try {
      const imgBuffer = await fs.readFile(filepath);
      const ext = path.extname(filename).toLowerCase();
      const contentType = ext === '.webp' ? 'image/webp' : ext === '.png' ? 'image/png' : 'image/jpeg';
      res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
      return res.end(imgBuffer);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
  }

  // Serve public images (/images/...)
  if (method === 'GET' && url.pathname.startsWith('/images/')) {
    try {
      const decodedPath = decodeURIComponent(url.pathname);
      const publicImagesRoot = path.resolve(siteRoot, 'public', 'images');
      const relativePath = decodedPath.replace(/^\/images\/?/, '');
      const fullPath = path.resolve(publicImagesRoot, relativePath);

      // パストラバーサル防止チェック: public/images 配下に収まっているか確認
      if (!fullPath.startsWith(publicImagesRoot + path.sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        return res.end('Forbidden');
      }

      const imgBuffer = await fs.readFile(fullPath);
      const ext = path.extname(fullPath).toLowerCase();
      const mimeTypes = {
        '.webp': 'image/webp',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.svg': 'image/svg+xml',
        '.gif': 'image/gif',
        '.avif': 'image/avif',
        '.ico': 'image/x-icon'
      };
      const contentType = mimeTypes[ext] || 'application/octet-stream';

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': 'no-cache'
      });
      return res.end(imgBuffer);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Image Not Found');
    }
  }

  
  // Media Assets API (Phase 3)
  if (method === 'GET' && url.pathname === '/api/media/list') {
    try {
      const slug = url.searchParams.get('slug');
      const result = await getMediaAssets(slug);
      return sendJSON(result);
    } catch (err) {
      console.error('Error fetching media list:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'GET' && url.pathname === '/api/media/unused') {
    try {
      const result = await getMediaAssets();
      const unusedOnly = result.images.filter(img => img.isUnused);
      return sendJSON({
        images: unusedOnly,
        totalCount: unusedOnly.length,
        totalSize: unusedOnly.reduce((sum, img) => sum + img.size, 0)
      });
    } catch (err) {
      console.error('Error fetching unused media:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/media/delete') {
    try {
      const body = await getBody();
      if (!body.url) {
        return sendJSON({ error: 'URLが必要です' }, 400);
      }
      const result = await deleteMediaAsset(body.url);
      return sendJSON(result);
    } catch (err) {
      console.error('Error deleting media:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  
  // Pages List API
  if (method === 'GET' && url.pathname === '/api/pages') {
    try {
      const pagesDir = path.join(siteRoot, 'src', 'pages');
      let files = [];
      try {
        files = await fs.readdir(pagesDir);
      } catch (e) {
        return sendJSON({ success: true, pages: [] });
      }

      const pages = [];
      for (const f of files) {
        if (!f.endsWith('.astro')) continue;
        const fullPath = path.join(pagesDir, f);
        const stat = await fs.stat(fullPath);
        if (stat.isDirectory()) continue;
        const fileContent = await fs.readFile(fullPath, 'utf-8');
        const meta = parseAstroPageMeta(f, fileContent);
        pages.push(meta);
      }
      return sendJSON({ success: true, pages });
    } catch (err) {
      console.error('Error fetching pages:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  // Page Content API
  if (method === 'GET' && url.pathname === '/api/pages/content') {
    try {
      const slug = url.searchParams.get('slug');
      if (!slug) return sendJSON({ error: 'Missing slug' }, 400);

      const filePath = path.join(siteRoot, 'src', 'pages', `${slug}.astro`);
      let fileContent = '';
      try {
        fileContent = await fs.readFile(filePath, 'utf-8');
      } catch (e) {
        return sendJSON({ error: 'Page not found' }, 404);
      }

      const meta = parseAstroPageMeta(`${slug}.astro`, fileContent);

      const prose = extractProse(fileContent);

      return sendJSON({
        success: true,
        slug,
        meta,
        fullContent: fileContent,
        proseContent: prose ?? '',
        hasProse: prose !== null
      });
    } catch (err) {
      console.error('Error fetching page content:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  // Page Save API
  if (method === 'POST' && url.pathname === '/api/pages/save') {
    try {
      const body = await getBody();
      if (!body.slug || body.content === undefined) {
        return sendJSON({ error: 'Missing slug or content' }, 400);
      }

      const filePath = path.join(siteRoot, 'src', 'pages', `${body.slug}.astro`);
      let existing = '';
      try {
        existing = await fs.readFile(filePath, 'utf-8');
      } catch (e) {
        return sendJSON({ error: 'Page not found' }, 404);
      }

      let finalContent = body.content;
      if (body.mode === 'prose') {
        finalContent = replaceProse(existing, body.content);
        if (finalContent === null) {
          return sendJSON({ error: '本文の位置を特定できないため保存できません' }, 400);
        }
      }

      if (body.title) {
        finalContent = updateAstroPageTitle(finalContent, body.title);
      }

      await fs.writeFile(filePath, finalContent, 'utf-8');
      return sendJSON({ success: true, message: 'Page saved successfully' });
    } catch (err) {
      console.error('Error saving page:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  // Page Create API
  if (method === 'POST' && url.pathname === '/api/pages/create') {
    try {
      const body = await getBody();
      if (!body.slug || !body.title) {
        return sendJSON({ error: 'Slug and title are required' }, 400);
      }

      const cleanSlug = body.slug.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
      const filePath = path.join(siteRoot, 'src', 'pages', `${cleanSlug}.astro`);
      
      let alreadyExists = false;
      try {
        await fs.access(filePath);
        alreadyExists = true;
      } catch (e) {
        alreadyExists = false;
      }

      if (alreadyExists) {
        return sendJSON({ error: 'Page with this slug already exists' }, 400);
      }

      const eyebrow = body.eyebrow || body.title;
      const description = body.description || '';

      const template = `---
import BaseLayout from '../layouts/BaseLayout.astro';
---

<BaseLayout title="${body.title}" description="${description}">
<div class="shell">
<section class="content-panel">
<div class="page-heading">
<p class="eyebrow">${eyebrow}</p>
<h1>${body.title}</h1>
<p class="page-lead">${description}</p>
</div>

<div class="prose">
<p>ここにページの本文を入力してください。</p>
</div>
</section>
</div>
</BaseLayout>
`;

      await fs.writeFile(filePath, template, 'utf-8');
      return sendJSON({ success: true, slug: cleanSlug });
    } catch (err) {
      console.error('Error creating page:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'GET' && url.pathname === '/api/posts') {
    const posts = await getPosts();
    return sendJSON(posts);
  }

  // Article Content Read & Save APIs
  if (method === 'GET' && url.pathname === '/api/posts/article-content') {
    const slug = url.searchParams.get('slug');
    if (!slug) return sendJSON({ error: 'Missing slug' }, 400);

    const articlePath = path.join(ARTICLES_DIR, `${slug}.astro`);
    try {
      const content = await fs.readFile(articlePath, 'utf8');
      return sendJSON({ slug, content });
    } catch {
      return sendJSON({ error: `Article file ${slug}.astro not found.` }, 404);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/save-article-content') {
    try {
      const body = await getBody();
      if (!body.slug || body.content === undefined) {
        return sendJSON({ error: 'Missing slug or content' }, 400);
      }

      const articlePath = path.join(ARTICLES_DIR, `${body.slug}.astro`);
      // 埋め込まれた画像はファイルに分けてから本文を保存する
      const extracted = await extractInlineImages(body.slug, String(body.content));
      if (extracted.error) return sendJSON({ error: extracted.error }, 400);
      for (const image of extracted.images) {
        const imagePath = path.join(siteRoot, image.path);
        await fs.mkdir(path.dirname(imagePath), { recursive: true });
        await fs.writeFile(imagePath, Buffer.from(image.base64, 'base64'));
      }
      await fs.writeFile(articlePath, extracted.content, 'utf8');

      // Sync headings automatically
      try {
        const scriptPath = path.join(cmsRoot, 'scripts', 'sync-astro-post-headings.mjs');
        await execFileAsync('node', [scriptPath], { cwd: siteRoot });
      } catch (syncErr) {
        console.error('Heading sync failed after article save:', syncErr);
      }

      return sendJSON({ success: true });
    } catch (err) {
      console.error('Error saving article content:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  // Article Inline Image Upload (WebP) API
  if (method === 'POST' && url.pathname === '/api/posts/upload-article-image') {
    try {
      const body = await getBody();
      if (!body.slug || !body.imageBase64) {
        return sendJSON({ error: 'Missing slug or image data' }, 400);
      }
      const result = await processArticleImageUpload(body.slug, body.imageBase64, body.filename);
      return sendJSON({ success: true, ...result });
    } catch (err) {
      console.error('Error uploading article image:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/create') {
    try {
      const body = await getBody();
      
      const scriptPath = path.join(cmsRoot, 'scripts', 'new-astro-post.mjs');
      const args = [
        scriptPath,
        '--slug', body.slug,
        '--title', body.title,
        '--description', body.description,
        '--date', body.date,
      ];
      if (body.category) args.push('--category', body.category);
      if (body.tag) args.push('--tag', body.tag);
      if (body.thumbnail || body.thumbnailBase64) args.push('--thumbnail');
      if (body.publish) args.push('--publish');

      const { stdout } = await execFileAsync('node', args, { cwd: siteRoot });

      if (body.thumbnailBase64) {
        await processThumbnailUpload(body.slug, body.thumbnailBase64);
      }

      if (body.isAiGenerated) {
        await updatePostMeta(body.slug, { isAiGenerated: true });
      }

      return sendJSON({ success: true, output: stdout });
    } catch (err) {
      console.error('Error creating post:', err);
      return sendJSON({ error: err.stderr || err.stdout || err.message || 'Failed to create post' }, 400);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/upload-thumbnail') {
    try {
      const body = await getBody();
      if (!body.slug || !body.imageBase64) {
        return sendJSON({ error: 'Missing slug or image data' }, 400);
      }
      const filename = await processThumbnailUpload(body.slug, body.imageBase64);
      return sendJSON({ success: true, filename });
    } catch (err) {
      console.error('Error uploading thumbnail:', err);
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/update-meta') {
    try {
      const body = await getBody();
      await updatePostMeta(body.slug, body);
      return sendJSON({ success: true });
    } catch (err) {
      return sendJSON({ error: err.message }, err.status || 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/toggle-ai') {
    try {
      const body = await getBody();
      const newStatus = await toggleAiGenerated(body.slug);
      return sendJSON({ success: true, isAiGenerated: newStatus });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/open') {
    try {
      const body = await getBody();
      const articlePath = path.join(siteRoot, 'src', 'articles', `${body.slug}.astro`);
      const result = await openInEditor(articlePath);
      return sendJSON(result);
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/toggle-draft') {
    try {
      const body = await getBody();
      await toggleDraft(body.slug);
      return sendJSON({ success: true });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/sync-headings') {
    try {
      const scriptPath = path.join(cmsRoot, 'scripts', 'sync-astro-post-headings.mjs');
      const { stdout } = await execFileAsync('node', [scriptPath], { cwd: siteRoot });
      return sendJSON({ success: true, output: stdout });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/check-images') {
    try {
      const scriptPath = path.join(cmsRoot, 'scripts', 'check-image-references.mjs');
      const { stdout } = await execFileAsync('node', [scriptPath], { cwd: siteRoot });
      return sendJSON({ success: true, output: stdout });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  // カテゴリの親子関係とプロフィール
  if (url.pathname === '/api/categories' || url.pathname === '/api/profile') {
    const isCategories = url.pathname === '/api/categories';
    const filePath = isCategories ? CATEGORIES_PATH : PROFILE_PATH;
    try {
      if (method === 'GET') {
        const text = await readSiteText(filePath);
        return sendJSON(isCategories ? { parents: parseCategoryParents(text) } : parseProfile(text));
      }
      if (method === 'POST') {
        const body = await getBody();
        const result = isCategories ? validateCategoryParents(body?.parents) : validateProfile(body);
        if (result.error) return sendJSON({ error: result.error }, 400);
        const text = isCategories ? serializeCategoryParents(result.parents) : serializeProfile(result.profile);
        await fs.writeFile(path.join(siteRoot, filePath), text, 'utf8');
        return sendJSON({ success: true, ...(isCategories ? { parents: result.parents } : result.profile) });
      }
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  // 下書き記事の削除
  if (method === 'GET' && url.pathname === '/api/posts/delete-plan') {
    try {
      const plan = await planPostDeletion(url.searchParams.get('slug'));
      if (plan.error) return sendJSON({ error: plan.error }, plan.status);
      return sendJSON({ files: plan.files, keptImages: plan.keptImages, linkedFrom: plan.linkedFrom });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  if (method === 'POST' && url.pathname === '/api/posts/delete') {
    try {
      const body = await getBody();
      if (body.confirmSlug !== body.slug) return sendJSON({ error: '確認のslugが一致しません' }, 400);
      const plan = await planPostDeletion(body.slug);
      if (plan.error) return sendJSON({ error: plan.error }, plan.status);
      await fs.writeFile(path.join(siteRoot, POSTS_META_PATH), plan.metaText, 'utf8');
      for (const filePath of plan.files) {
        await fs.rm(path.join(siteRoot, filePath), { force: true });
      }
      // 画像フォルダは空になった場合だけ消える
      await fs.rmdir(path.join(PUBLIC_IMAGES_DIR, body.slug)).catch(() => {});
      return sendJSON({ success: true, deleted: plan.files });
    } catch (err) {
      return sendJSON({ error: err.message }, 500);
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

// 外部（LAN）からは接続させず、このPCからの接続のみ受け付ける
const ipv6Server = http.createServer((req, res) => server.emit('request', req, res));
ipv6Server.on('error', (err) => {
  console.warn(`IPv6 (::1) では待ち受けできません: ${err.code}`);
});
server.once('listening', () => {
  const { port } = server.address();
  ipv6Server.listen(port, '::1');
  console.log(`\n🚀 stellorbit.net 記事管理CMS running at: http://localhost:${port}\n`);
});

// Port fallback handler
function startServer(port) {
  server.removeAllListeners('error');
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Port ${port} is in use, retrying on port ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('Server error:', err);
    }
  });
  server.listen(port, '127.0.0.1');
}

startServer(DEFAULT_PORT);
