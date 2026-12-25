/**
 * Cloudflare Worker for stellorbit.net CMS
 * Full-featured GitHub REST API integration
 */

import { assignHeadingIds, extractHeadings, formatHeadings, replaceHeadings } from './headings.js';
import { fetchDeployStatus } from './deploy-status.js';
import { extractProse, replaceProse } from './page-prose.js';
import { applyUpdatedDate } from './updated-date.js';
import { extractInlineImages } from './inline-images.js';
import { CATEGORIES_PATH, parseCategoryParents, serializeCategoryParents, validateCategoryParents } from './categories.js';
import { PROFILE_PATH, parseProfile, serializeProfile, validateProfile } from './profile.js';
import { POSTS_META_PATH, buildDeletion, isReferenceSource } from './delete-post.js';

// slug は GitHub 上のファイルパスに使うため、形式を固定する
const SAFE_SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const SLUG_ROUTES = new Set([
  '/api/posts/article-content',
  '/api/posts/save-article-content',
  '/api/posts/upload-article-image',
  '/api/posts/upload-thumbnail',
  '/api/posts/update-meta',
  '/api/posts/toggle-ai',
  '/api/posts/toggle-draft',
  '/api/posts/delete-plan',
  '/api/posts/delete',
]);

// CMS自身の画面以外（別サイト）からの呼び出しを拒否する
function isCrossSite(request, url) {
  const origin = request.headers.get('Origin');
  if (origin !== null) return origin !== url.origin;
  return request.headers.get('Sec-Fetch-Site') === 'cross-site' && url.pathname.startsWith('/api/');
}

async function hasInvalidSlug(request, url) {
  if (!SLUG_ROUTES.has(url.pathname)) return false;
  let slug = url.searchParams.get('slug');
  if (request.method === 'POST') {
    const body = await request.clone().json().catch(() => null);
    slug = body?.slug;
  }
  return !(typeof slug === 'string' && SAFE_SLUG.test(slug));
}

// 対象フォルダの外を指すパス（.. や \ など）を拒否する
function isSafeAssetPath(value) {
  return !/[\\?#%]/.test(value) && value.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
    },
  });
}

function errorResponse(message, status = 500, details = null) {
  return jsonResponse({ error: message, details }, status);
}

// GitHub API Helper
async function callGitHub(path, env, options = {}) {
  const owner = env.GITHUB_OWNER || 'stellorbit';
  const repo = env.GITHUB_REPO || 'stellorbitnet-ver2';
  const token = env.GITHUB_PAT || env.GITHUB_TOKEN || env.PAT || env.GITHUB_ACCESS_TOKEN;

  if (!token) {
    const availableKeys = Object.keys(env).filter(k => k !== 'ASSETS');
    throw new Error(`GITHUB_PAT is not configured in Worker environment variables. (Detected keys: [${availableKeys.join(', ')}])`);
  }

  const url = `https://api.github.com/repos/${owner}/${repo}${path}`;
  const headers = {
    'User-Agent': 'stellorbit-cms-worker',
    'Accept': options.raw ? 'application/vnd.github.v3.raw' : 'application/vnd.github.v3+json',
    'Authorization': `Bearer ${token}`,
    ...(options.headers || {}),
  };

  const response = await fetch(url, {
    ...options,
    headers,
  });

  return response;
}

// Fetch text file contents from GitHub (ref: 読み込むコミット。省略時はブランチ先頭)
async function getGitHubFile(filePath, env, ref) {
  const target = ref || env.GITHUB_BRANCH || 'main';
  const res = await callGitHub(`/contents/${filePath}?ref=${target}`, env);
  if (!res.ok) {
    if (res.status === 404) return null;
    const errText = await res.text();
    throw new Error(`GitHub API error (${res.status}) on ${filePath}: ${errText}`);
  }
  const data = await res.json();
  // 1MBを超えるファイルは本文が空で返る。空のまま扱うと保存で内容が消えるため、同じ版(sha)の全文を読み直す
  if (data.encoding !== 'base64') {
    const raw = await callGitHub(`/git/blobs/${data.sha}`, env, { raw: true });
    if (!raw.ok) throw new Error(`GitHub API error (${raw.status}) on ${filePath}: ${await raw.text()}`);
    return { content: await raw.text(), sha: data.sha };
  }
  const content = atob(data.content.replace(/\n/g, ''));
  const bytes = Uint8Array.from(content, c => c.charCodeAt(0));
  const decoded = new TextDecoder('utf-8').decode(bytes);
  return { content: decoded, sha: data.sha };
}

// Fetch binary file from GitHub (e.g. images)
async function getGitHubBinary(filePath, env) {
  const branch = env.GITHUB_BRANCH || 'main';
  const res = await callGitHub(`/contents/${filePath}?ref=${branch}`, env, { raw: true });
  if (!res.ok) {
    if (res.status === 404) return null;
    throw new Error(`GitHub Binary error (${res.status}) on ${filePath}`);
  }
  return await res.arrayBuffer();
}

// Get the HEAD commit sha of the target branch
async function getBranchHeadSha(env) {
  const branch = env.GITHUB_BRANCH || 'main';
  const refRes = await callGitHub(`/git/ref/heads/${branch}`, env);
  if (!refRes.ok) {
    throw new Error(`Failed to get ref for branch ${branch}: ${await refRes.text()}`);
  }
  const refData = await refRes.json();
  return refData.object.sha;
}

// Atomic Multi-file Commit using GitHub Git Data API
// baseSha: ファイルを読み込んだコミット。指定すると、その後にブランチが進んでいた場合は更新に失敗する
async function commitMultipleFiles(files, commitMessage, env, baseSha) {
  const branch = env.GITHUB_BRANCH || 'main';

  // 1. Get HEAD commit sha
  const parentSha = baseSha || await getBranchHeadSha(env);

  // 2. Get base tree sha
  const commitRes = await callGitHub(`/git/commits/${parentSha}`, env);
  if (!commitRes.ok) {
    throw new Error(`Failed to get commit ${parentSha}: ${await commitRes.text()}`);
  }
  const commitData = await commitRes.json();
  const baseTreeSha = commitData.tree.sha;

  // 3. Create blobs for each file
  const treeItems = [];
  for (const f of files) {
    // sha: null を指定したパスは削除される
    if (f.delete) {
      treeItems.push({ path: f.path, mode: '100644', type: 'blob', sha: null });
      continue;
    }
    const isBase64 = f.encoding === 'base64';
    const blobRes = await callGitHub(`/git/blobs`, env, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: f.content,
        encoding: isBase64 ? 'base64' : 'utf-8',
      }),
    });
    if (!blobRes.ok) {
      throw new Error(`Failed to create blob for ${f.path}: ${await blobRes.text()}`);
    }
    const blobData = await blobRes.json();
    treeItems.push({
      path: f.path,
      mode: '100644',
      type: 'blob',
      sha: blobData.sha,
    });
  }

  // 4. Create new tree
  const treeRes = await callGitHub(`/git/trees`, env, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      base_tree: baseTreeSha,
      tree: treeItems,
    }),
  });
  if (!treeRes.ok) {
    throw new Error(`Failed to create git tree: ${await treeRes.text()}`);
  }
  const newTreeData = await treeRes.json();

  // 5. Create new commit
  const newCommitRes = await callGitHub(`/git/commits`, env, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: commitMessage,
      tree: newTreeData.sha,
      parents: [parentSha],
    }),
  });
  if (!newCommitRes.ok) {
    throw new Error(`Failed to create git commit: ${await newCommitRes.text()}`);
  }
  const newCommitData = await newCommitRes.json();

  // 6. Update branch ref
  const updateRefRes = await callGitHub(`/git/refs/heads/${branch}`, env, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sha: newCommitData.sha,
      force: false,
    }),
  });
  if (!updateRefRes.ok) {
    throw new Error(`Failed to update branch ref: ${await updateRefRes.text()}`);
  }

  return newCommitData;
}

// Single file PUT helper
async function putGitHubFile(filePath, content, message, sha, env, isBase64 = false) {
  const branch = env.GITHUB_BRANCH || 'main';
  let base64Content = '';
  if (isBase64 && typeof content === 'string') {
    base64Content = content;
  } else if (typeof content === 'string') {
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    base64Content = btoa(binary);
  } else if (content instanceof ArrayBuffer || content instanceof Uint8Array) {
    const bytes = new Uint8Array(content);
    let binary = '';
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    base64Content = btoa(binary);
  }

  const body = { message, content: base64Content, branch };
  if (sha) body.sha = sha;

  const res = await callGitHub(`/contents/${filePath}`, env, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`GitHub commit error (${res.status}): ${await res.text()}`);
  }
  return await res.json();
}

// テキストファイルを保存する。内容が同じ場合はコミットしない
async function saveGitHubText(filePath, content, message, env) {
  const current = await getGitHubFile(filePath, env);
  if (current && current.content === content) return;
  await putGitHubFile(filePath, content, message, current?.sha, env);
}

// 複数ファイルの中身を1回の通信でまとめて読む（Workerの外部通信数の上限を超えないため）
const GRAPHQL_BATCH_SIZE = 100;

async function readGitHubTexts(paths, ref, env) {
  const token = env.GITHUB_PAT || env.GITHUB_TOKEN || env.PAT || env.GITHUB_ACCESS_TOKEN;
  const variables = { owner: env.GITHUB_OWNER || 'stellorbit', repo: env.GITHUB_REPO || 'stellorbitnet-ver2' };
  const results = [];
  for (let start = 0; start < paths.length; start += GRAPHQL_BATCH_SIZE) {
    const batch = paths.slice(start, start + GRAPHQL_BATCH_SIZE);
    const fields = batch
      .map((filePath, i) => `f${i}: object(expression: ${JSON.stringify(`${ref}:${filePath}`)}) { ... on Blob { text isTruncated } }`)
      .join(' ');
    const res = await fetch('https://api.github.com/graphql', {
      method: 'POST',
      headers: { 'User-Agent': 'stellorbit-cms-worker', 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: `query($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${fields} } }`,
        variables,
      }),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL error (${res.status}): ${await res.text()}`);
    const data = await res.json();
    if (data.errors) throw new Error(`GitHub GraphQL error: ${data.errors.map((e) => e.message).join(' / ')}`);
    for (const [i, filePath] of batch.entries()) {
      const blob = data.data?.repository?.[`f${i}`];
      let content = blob?.text;
      // GraphQLは約512KBを超える本文を途中で切るため、そのファイルだけ個別に全文を読み直す
      if (blob?.isTruncated) {
        const raw = await callGitHub(`/contents/${filePath}?ref=${ref}`, env, { raw: true });
        content = raw.ok ? await raw.text() : undefined;
      }
      // 参照の確認漏れがあると使用中の画像まで消すため、読めないファイルがあれば中止する
      if (typeof content !== 'string') throw new Error(`参照の確認ができないファイルがあります: ${filePath}`);
      results.push({ path: filePath, text: content });
    }
  }
  return results;
}

async function planPostDeletion(slug, env) {
  const headSha = await getBranchHeadSha(env);
  const treeRes = await callGitHub(`/git/trees/${headSha}?recursive=1`, env);
  if (!treeRes.ok) throw new Error(`Failed to fetch git tree: ${await treeRes.text()}`);
  const tree = await treeRes.json();
  if (tree.truncated) throw new Error('ファイル一覧を取得しきれないため、削除を中止しました');
  const allPaths = tree.tree.filter((item) => item.type === 'blob').map((item) => item.path);
  const sources = await readGitHubTexts(allPaths.filter(isReferenceSource), headSha, env);
  return { headSha, ...buildDeletion({ slug, allPaths, sources, findEntryRange }) };
}

// Single file DELETE helper
async function deleteGitHubFile(filePath, message, sha, env) {
  const branch = env.GITHUB_BRANCH || 'main';
  const res = await callGitHub(`/contents/${filePath}`, env, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha, branch }),
  });

  if (!res.ok) {
    throw new Error(`GitHub delete error (${res.status}): ${await res.text()}`);
  }
  return await res.json();
}

// Helper: AST & Metadata Find Entry Range in astro-posts.ts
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

// Helper: Make new entry string for astro-posts.ts
function makeMetaEntry({ slug, title, description, date, category, tag, draft, isAiGenerated }) {
  const quote = (v) => JSON.stringify(v);
  const splitList = (v) => {
    if (!v) return [];
    if (Array.isArray(v)) return v;
    return String(v).split(',').map(s => s.trim()).filter(Boolean);
  };
  const formatArray = (arr) => `[${arr.map(quote).join(', ')}]`;
  const draftLine = draft ? '\n\t\tdraft: true,' : '';
  const aiLine = isAiGenerated ? '\n\t\tisAiGenerated: true,' : '';
  // makeArticleTemplate の見出しと一致させる
  const headingsBlock = formatHeadings([{ depth: 2, slug: 'intro', text: '本文' }], '\t\t');

  return `\t{
\t\tslug: ${quote(slug)},
\t\ttitle: ${quote(title)},
\t\tdescription: ${quote(description)},
\t\tpubDate: new Date(${quote(date)}),
\t\ttags: ${formatArray(splitList(tag))},
\t\tcategories: ${formatArray(splitList(category))},${draftLine}${aiLine}
${headingsBlock}
\t}`;
}

function makeArticleTemplate({ title }) {
  return `<h2 id="intro">本文</h2>\n\n<p>${title} の本文を書き始めます。</p>\n`;
}

function makePageTemplate(slug, hasThumb) {
  if (hasThumb) {
    return `---
import ArticleBody from '../../articles/${slug}.astro';
import thumbnail from '../../assets/post-thumbnails/${slug}.webp';
import { getAstroPost } from '../../content/astro-posts';
import BlogPost from '../../layouts/BlogPost.astro';

const post = getAstroPost('${slug}');

if (!post) {
\tthrow new Error('Astro post metadata not found: ${slug}');
}
---

<BlogPost
\ttitle={post.title}
\tdescription={post.description}
\tpubDate={post.pubDate}
\tupdatedDate={post.updatedDate}
\theroImage={thumbnail}
\theadings={post.headings}
\tisAiGenerated={post.isAiGenerated}
>
\t<ArticleBody />
</BlogPost>
`;
  }
  return `---
import ArticleBody from '../../articles/${slug}.astro';
import { getAstroPost } from '../../content/astro-posts';
import BlogPost from '../../layouts/BlogPost.astro';

const post = getAstroPost('${slug}');

if (!post) {
\tthrow new Error('Astro post metadata not found: ${slug}');
}
---

<BlogPost
\ttitle={post.title}
\tdescription={post.description}
\tpubDate={post.pubDate}
\tupdatedDate={post.updatedDate}
\theadings={post.headings}
\tisAiGenerated={post.isAiGenerated}
>
\t<ArticleBody />
</BlogPost>
`;
}

// OGP Fetcher in Cloudflare Worker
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

  // CVE-2026-111497 (Brotli RCE) 対策: Accept-Encoding を明示
  const response = await fetch(targetUrl.href, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Encoding': 'gzip, deflate'
    },
    signal: AbortSignal.timeout(6000),
    redirect: 'follow',
  });

  if (!response.ok) {
    throw new Error(`サイトからの応答エラー (ステータス: ${response.status})`);
  }

  const html = await response.text();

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
      .replace(/&#39;/g, "'");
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
    domain: targetUrl.hostname,
  };
}


// --- Astro Page Meta Parser & Updater for Worker ---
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

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (isCrossSite(request, url)) {
      return new Response('Forbidden', { status: 403 });
    }
    if (await hasInvalidSlug(request, url)) {
      return errorResponse('Missing or invalid slug', 400);
    }

    // 1. Health check & Diagnostics API
    if (url.pathname === '/api/health') {
      const token = env.GITHUB_PAT || env.GITHUB_TOKEN || env.PAT || env.GITHUB_ACCESS_TOKEN;
      const availableKeys = Object.keys(env).filter(k => k !== 'ASSETS');
      return jsonResponse({
        status: 'ok',
        mode: 'cloudflare-worker',
        hasPat: Boolean(token),
        detectedVariables: availableKeys,
        owner: env.GITHUB_OWNER || 'stellorbit',
        repo: env.GITHUB_REPO || 'stellorbitnet-ver2',
        branch: env.GITHUB_BRANCH || 'main',
      });
    }

    // 2. 本番への反映状況
    if (url.pathname === '/api/deploy-status' && request.method === 'GET') {
      return jsonResponse({ targets: await fetchDeployStatus(env) });
    }

    // 3. Serve thumbnails from GitHub (src/assets/post-thumbnails/<file>)
    if (url.pathname.startsWith('/api/thumbnails/')) {
      try {
        const filename = decodeURIComponent(url.pathname.replace('/api/thumbnails/', ''));
        if (filename.includes('/') || !isSafeAssetPath(filename)) {
          return new Response('Forbidden', { status: 403 });
        }
        const filePath = `src/assets/post-thumbnails/${filename}`;
        const buffer = await getGitHubBinary(filePath, env);
        if (!buffer) {
          return new Response('Thumbnail Not Found', { status: 404 });
        }
        const ext = filename.split('.').pop().toLowerCase();
        const contentType = ext === 'webp' ? 'image/webp' : ext === 'png' ? 'image/png' : 'image/jpeg';
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Cache-Control': 'public, max-age=604800, immutable',
          },
        });
      } catch (err) {
        return new Response('Thumbnail Error: ' + err.message, { status: 500 });
      }
    }

    // 4. Serve public images from GitHub (public/images/<file>)
    if (url.pathname.startsWith('/images/')) {
      try {
        const relativePath = decodeURIComponent(url.pathname.replace(/^\/images\/?/, ''));
        if (!isSafeAssetPath(relativePath)) {
          return new Response('Forbidden', { status: 403 });
        }
        const filePath = `public/images/${relativePath}`;
        let buffer = await getGitHubBinary(filePath, env);
        if (!buffer) {
          return new Response('Image Not Found', { status: 404 });
        }

        // 二重Base64保存の自動検出＆復元フォールバック (破損画像の自己修復配信)
        const checkBytes = new Uint8Array(buffer.slice(0, 32));
        const checkStr = String.fromCharCode(...checkBytes);
        if (/^(UklGR|iVBOR|\/9j\/|R0lGO)/.test(checkStr)) {
          try {
            const fullText = new TextDecoder().decode(buffer).trim();
            const binaryStr = atob(fullText);
            const recovered = new Uint8Array(binaryStr.length);
            for (let i = 0; i < binaryStr.length; i++) {
              recovered[i] = binaryStr.charCodeAt(i);
            }
            buffer = recovered.buffer;
          } catch(e) {
            console.error('Base64 decode fallback failed:', e);
          }
        }

        const ext = relativePath.split('.').pop().toLowerCase();
        const mimeTypes = {
          webp: 'image/webp',
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          svg: 'image/svg+xml',
          gif: 'image/gif',
          avif: 'image/avif',
        };
        return new Response(buffer, {
          status: 200,
          headers: {
            'Content-Type': mimeTypes[ext] || 'application/octet-stream',
            'Cache-Control': 'public, max-age=604800, immutable',
          },
        });
      } catch (err) {
        return new Response('Image Error: ' + err.message, { status: 500 });
      }
    }

    // 5. OGP fetch API for Link Cards
    if (url.pathname === '/api/ogp' && request.method === 'GET') {
      const targetUrl = url.searchParams.get('url');
      if (!targetUrl) return errorResponse('URLパラメータが必要です', 400);
      try {
        const ogpData = await fetchOgpData(targetUrl);
        return jsonResponse(ogpData);
      } catch (err) {
        return errorResponse(err.message, 400);
      }
    }

    // 6. API Routing
    if (url.pathname.startsWith('/api/')) {
      try {
        // Fetch Post Metadata
        
      // Pages List API
      if (url.pathname === '/api/pages' && request.method === 'GET') {
        try {
          const branch = env.GITHUB_BRANCH || 'main';
          const treeRes = await callGitHub(`/git/trees/${branch}?recursive=1`, env);
          if (!treeRes.ok) {
            return errorResponse('Failed to fetch repository tree', 500);
          }
          const treeData = await treeRes.json();
          const pageFiles = (treeData.tree || []).filter(item => 
            item.type === 'blob' && 
            item.path.startsWith('src/pages/') && 
            item.path.endsWith('.astro')
          );

          const pages = [];
          for (const item of pageFiles) {
            const filename = item.path.replace('src/pages/', '');
            if (filename.includes('/')) continue;
            try {
              const fileData = await getGitHubFile(item.path, env);
              if (fileData && fileData.content) {
                const meta = parseAstroPageMeta(filename, fileData.content);
                pages.push(meta);
              }
            } catch (fileErr) {
              console.error('Error fetching page file:', item.path, fileErr);
            }
          }

          return jsonResponse({ success: true, pages });
        } catch (err) {
          console.error('Error in GET /api/pages:', err);
          return errorResponse(err.message, 500);
        }
      }

      // Page Content API
      if (url.pathname === '/api/pages/content' && request.method === 'GET') {
        try {
          const slug = url.searchParams.get('slug');
          if (!slug) return errorResponse('Missing slug', 400);

          const cleanSlug = slug.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
          const filePath = `src/pages/${cleanSlug}.astro`;
          const fileData = await getGitHubFile(filePath, env);
          if (!fileData) {
            return errorResponse('Page not found', 404);
          }

          const meta = parseAstroPageMeta(`${cleanSlug}.astro`, fileData.content);

          const prose = extractProse(fileData.content);

          return jsonResponse({
            success: true,
            slug: cleanSlug,
            sha: fileData.sha,
            meta,
            fullContent: fileData.content,
            proseContent: prose ?? '',
            hasProse: prose !== null
          });
        } catch (err) {
          console.error('Error in GET /api/pages/content:', err);
          return errorResponse(err.message, 500);
        }
      }

      // Page Save API
      if (url.pathname === '/api/pages/save' && request.method === 'POST') {
        try {
          const body = await request.json();
          if (!body.slug || typeof body.content !== 'string') {
            return errorResponse('Missing slug or content', 400);
          }

          const cleanSlug = body.slug.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
          const filePath = `src/pages/${cleanSlug}.astro`;
          const fileData = await getGitHubFile(filePath, env);
          if (!fileData) {
            return errorResponse('Page not found on GitHub', 404);
          }

          let finalContent = body.content;
          if (body.mode === 'prose') {
            finalContent = replaceProse(fileData.content, body.content);
            if (finalContent === null) {
              return errorResponse('本文の位置を特定できないため保存できません', 400);
            }
          }

          if (body.title) {
            finalContent = updateAstroPageTitle(finalContent, body.title);
          }

          const commitMsg = `docs(page): update ${cleanSlug}.astro content via CMS`;
          await putGitHubFile(filePath, finalContent, commitMsg, fileData.sha, env);

          return jsonResponse({ success: true, message: 'Page saved successfully' });
        } catch (err) {
          console.error('Error in POST /api/pages/save:', err);
          return errorResponse(err.message, 500);
        }
      }

      // Page Create API
      if (url.pathname === '/api/pages/create' && request.method === 'POST') {
        try {
          const body = await request.json();
          if (!body.slug || !body.title) {
            return errorResponse('Slug and title are required', 400);
          }

          const cleanSlug = body.slug.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
          const filePath = `src/pages/${cleanSlug}.astro`;

          const existing = await getGitHubFile(filePath, env);
          if (existing) {
            return errorResponse('Page with this slug already exists', 400);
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

          const commitMsg = `feat(page): create new page ${cleanSlug}.astro via CMS`;
          await putGitHubFile(filePath, template, commitMsg, null, env);

          return jsonResponse({ success: true, slug: cleanSlug });
        } catch (err) {
          console.error('Error in POST /api/pages/create:', err);
          return errorResponse(err.message, 500);
        }
      }

        if (url.pathname === '/api/posts' && request.method === 'GET') {
          const candidatePaths = [
            'src/content/astro-posts.ts',
            'src/data/astro-posts.ts',
            'astro-posts.ts',
          ];
          let metaFile = null;
          let matchedPath = '';

          for (const p of candidatePaths) {
            metaFile = await getGitHubFile(p, env);
            if (metaFile) {
              matchedPath = p;
              break;
            }
          }

          if (!metaFile) {
            return errorResponse(`Could not find astro-posts.ts in repository (checked: ${candidatePaths.join(', ')})`, 404, {
              owner: env.GITHUB_OWNER || 'stellorbit',
              repo: env.GITHUB_REPO || 'stellorbitnet-ver2',
              branch: env.GITHUB_BRANCH || 'main',
            });
          }

          // Check thumbnails in repository
          const branch = env.GITHUB_BRANCH || 'main';
          const treeRes = await callGitHub(`/git/trees/${branch}?recursive=1`, env);
          const existingThumbnails = new Set();
          if (treeRes.ok) {
            const treeData = await treeRes.json();
            for (const item of (treeData.tree || [])) {
              if (item.path.startsWith('src/assets/post-thumbnails/')) {
                const fname = item.path.replace('src/assets/post-thumbnails/', '');
                existingThumbnails.add(fname);
              }
            }
          }

          // Parse metadata
          const metaText = metaFile.content;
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
              return str.split(',').map(s => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
            };

            let thumbFile = null;
            for (const ext of ['.webp', '.png', '.jpg', '.jpeg']) {
              if (existingThumbnails.has(`${slug}${ext}`)) {
                thumbFile = `${slug}${ext}`;
                break;
              }
            }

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

          return jsonResponse(posts);
        }

        // Create New Post (Atomic Multi-file Commit)
        if (url.pathname === '/api/posts/create' && request.method === 'POST') {
          const body = await request.json();
          const slug = String(body.slug || '').trim();
          if (!slug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
            return errorResponse('スラッグは半角英数字とハイフンのみ有効です', 400);
          }
          if (!body.title || !body.date) {
            return errorResponse('タイトルと日付は必須です', 400);
          }

          // Read current astro-posts.ts
          const metaPath = 'src/content/astro-posts.ts';
          const metaFile = await getGitHubFile(metaPath, env) || await getGitHubFile('src/data/astro-posts.ts', env);
          if (!metaFile) {
            return errorResponse('astro-posts.ts がリポジトリに見つかりません', 404);
          }

          if (new RegExp(`slug:\\s*['"]${slug}['"]`).test(metaFile.content)) {
            return errorResponse(`スラッグ "${slug}" の記事は既に存在します`, 400);
          }

          const hasThumbnail = Boolean(body.thumbnailBase64 || body.thumbnail);
          const draft = body.publish ? false : (body.draft === false ? false : true);
          const isAiGenerated = Boolean(body.isAiGenerated);

          // Prepare files to commit
          const filesToCommit = [];

          // 1. Article Body (src/articles/<slug>.astro)
          filesToCommit.push({
            path: `src/articles/${slug}.astro`,
            content: makeArticleTemplate({ title: body.title }),
            encoding: 'utf-8',
          });

          // 2. Page Template (src/pages/posts/<slug>.astro)
          filesToCommit.push({
            path: `src/pages/posts/${slug}.astro`,
            content: makePageTemplate(slug, hasThumbnail),
            encoding: 'utf-8',
          });

          // 3. Thumbnail Image (if provided)
          if (body.thumbnailBase64) {
            const rawBase64 = body.thumbnailBase64.replace(/^data:image\/\w+;base64,/, '');
            filesToCommit.push({
              path: `src/assets/post-thumbnails/${slug}.webp`,
              content: rawBase64,
              encoding: 'base64',
            });
          }

          // 4. Update astro-posts.ts
          const newEntry = makeMetaEntry({
            slug,
            title: body.title,
            description: body.description || '',
            date: body.date,
            category: body.category || '',
            tag: body.tag || '',
            draft,
            isAiGenerated,
          });

          const updatedMeta = metaFile.content.replace(
            /\r?\n\];\r?\n\r?\nexport function getAstroPost/,
            (match) => {
              const lineBreak = match.includes('\r\n') ? '\r\n' : '\n';
              return `,${lineBreak}${newEntry}${lineBreak}];${lineBreak}${lineBreak}export function getAstroPost`;
            }
          );

          if (updatedMeta === metaFile.content) {
            return errorResponse('astro-posts.ts へのエントリ挿入に失敗しました', 500);
          }

          filesToCommit.push({
            path: metaPath,
            content: updatedMeta,
            encoding: 'utf-8',
          });

          // Execute 1 atomic commit
          const commitMsg = `cms: create new post "${slug}"`;
          const result = await commitMultipleFiles(filesToCommit, commitMsg, env);

          return jsonResponse({ success: true, commit: result });
        }

        // Article Content Read
        if (url.pathname === '/api/posts/article-content' && request.method === 'GET') {
          const slug = url.searchParams.get('slug');
          if (!slug) return errorResponse('Missing slug', 400);

          const file = await getGitHubFile(`src/articles/${slug}.astro`, env);
          if (!file) return errorResponse(`Article src/articles/${slug}.astro not found`, 404);

          return jsonResponse({ slug, content: file.content, sha: file.sha });
        }

        // Article Content Save
        if (url.pathname === '/api/posts/save-article-content' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug || body.content === undefined) {
            return errorResponse('Missing slug or content', 400);
          }

          // 埋め込まれた画像はファイルに分け、本文と同じコミットで追加する
          const extracted = await extractInlineImages(body.slug, assignHeadingIds(String(body.content)));
          if (extracted.error) return errorResponse(extracted.error, 400);
          const { content } = extracted;
          const filesToCommit = [
            { path: `src/articles/${body.slug}.astro`, content, encoding: 'utf-8' },
            ...extracted.images.map((image) => ({ path: image.path, content: image.base64, encoding: 'base64' })),
          ];

          // 目次の読み込みとコミットを同じ基準コミットにそろえる
          const baseSha = await getBranchHeadSha(env);
          const metaPath = 'src/content/astro-posts.ts';
          const metaFile = await getGitHubFile(metaPath, env, baseSha);
          const range = metaFile ? findEntryRange(metaFile.content, body.slug) : null;

          // 目次に該当記事がない場合は本文だけを保存する
          if (range) {
            const entry = metaFile.content.slice(range.start, range.end);
            const updatedEntry = replaceHeadings(entry, extractHeadings(content));
            if (updatedEntry !== entry) {
              filesToCommit.push({
                path: metaPath,
                content: metaFile.content.slice(0, range.start) + updatedEntry + metaFile.content.slice(range.end),
                encoding: 'utf-8',
              });
            }
          }

          const commitMsg = `cms: update article content for ${body.slug}`;
          const commit = await commitMultipleFiles(filesToCommit, commitMsg, env, baseSha);

          return jsonResponse({ success: true, commit });
        }

        // Update Post Metadata
        if (url.pathname === '/api/posts/update-meta' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug) return errorResponse('Missing slug', 400);

          const metaPath = 'src/content/astro-posts.ts';
          const metaFile = await getGitHubFile(metaPath, env);
          if (!metaFile) return errorResponse('astro-posts.ts not found', 404);

          const range = findEntryRange(metaFile.content, body.slug);
          if (!range) return errorResponse(`Post entry for ${body.slug} not found in metadata`, 404);

          let entry = metaFile.content.slice(range.start, range.end);
          if (body.title !== undefined) {
            entry = entry.replace(/title:\s*['"]([\s\S]*?)['"],/, `title: ${JSON.stringify(body.title)},`);
          }
          if (body.description !== undefined) {
            entry = entry.replace(/description:\s*['"]([\s\S]*?)['"],/, `description: ${JSON.stringify(body.description)},`);
          }
          if (body.date !== undefined) {
            entry = entry.replace(/pubDate:\s*new Date\(['"]([^'"]+)['"]\)/, `pubDate: new Date(${JSON.stringify(body.date)})`);
          }
          // 公開日の置換後に処理し、今回指定された公開日と比較する
          if (body.updatedDate !== undefined) {
            const updated = applyUpdatedDate(entry, body.updatedDate);
            if (updated.error) return errorResponse(updated.error, 400);
            entry = updated.entry;
          }
          if (body.tags !== undefined) {
            const tagArr = Array.isArray(body.tags) ? body.tags : body.tags.split(',').map(t=>t.trim()).filter(Boolean);
            entry = entry.replace(/tags:\s*\[([\s\S]*?)\]/, `tags: ${JSON.stringify(tagArr)}`);
          }
          if (body.categories !== undefined) {
            const catArr = Array.isArray(body.categories) ? body.categories : body.categories.split(',').map(c=>c.trim()).filter(Boolean);
            entry = entry.replace(/categories:\s*\[([\s\S]*?)\]/, `categories: ${JSON.stringify(catArr)}`);
          }
          if (body.draft !== undefined) {
            const isDraft = Boolean(body.draft);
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
          if (body.isAiGenerated !== undefined) {
            const hasAi = /isAiGenerated:\s*true/.test(entry);
            if (body.isAiGenerated && !hasAi) {
              if (/categories:/.test(entry)) {
                entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
              } else {
                entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tisAiGenerated: true,`);
              }
            } else if (!body.isAiGenerated && hasAi) {
              entry = entry.replace(/\r?\n[ \t]*isAiGenerated:\s*true,?\r?/, '');
            }
          }

          const updatedMetaText = metaFile.content.slice(0, range.start) + entry + metaFile.content.slice(range.end);
          const commitMsg = `cms: update metadata for ${body.slug}`;
          const result = await putGitHubFile(metaPath, updatedMetaText, commitMsg, metaFile.sha, env);

          return jsonResponse({ success: true, commit: result.commit });
        }

        // Toggle AI Generated Status
        if (url.pathname === '/api/posts/toggle-ai' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug) return errorResponse('Missing slug', 400);

          const metaPath = 'src/content/astro-posts.ts';
          const metaFile = await getGitHubFile(metaPath, env);
          if (!metaFile) return errorResponse('astro-posts.ts not found', 404);

          const range = findEntryRange(metaFile.content, body.slug);
          if (!range) return errorResponse(`Post entry for ${body.slug} not found`, 404);

          let entry = metaFile.content.slice(range.start, range.end);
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

          const updatedMetaText = metaFile.content.slice(0, range.start) + entry + metaFile.content.slice(range.end);
          const commitMsg = `cms: toggle AI generated status for ${body.slug} to ${newStatus}`;
          const result = await putGitHubFile(metaPath, updatedMetaText, commitMsg, metaFile.sha, env);

          return jsonResponse({ success: true, isAiGenerated: newStatus, commit: result.commit });
        }

        // Toggle Draft Status
        if (url.pathname === '/api/posts/toggle-draft' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug) return errorResponse('Missing slug', 400);

          const metaPath = 'src/content/astro-posts.ts';
          const metaFile = await getGitHubFile(metaPath, env);
          if (!metaFile) return errorResponse('astro-posts.ts not found', 404);

          const range = findEntryRange(metaFile.content, body.slug);
          if (!range) return errorResponse(`Post entry for ${body.slug} not found`, 404);

          let entry = metaFile.content.slice(range.start, range.end);
          if (/draft:\s*true/.test(entry)) {
            entry = entry.replace(/\r?\n[ \t]*draft:\s*true,?/, '');
          } else {
            if (/categories:/.test(entry)) {
              entry = entry.replace(/(categories:[^\n]+)/, `$1\n\t\tdraft: true,`);
            } else {
              entry = entry.replace(/(slug:[^\n]+)/, `$1\n\t\tdraft: true,`);
            }
          }

          const updatedMetaText = metaFile.content.slice(0, range.start) + entry + metaFile.content.slice(range.end);
          const commitMsg = `cms: toggle draft status for ${body.slug}`;
          const result = await putGitHubFile(metaPath, updatedMetaText, commitMsg, metaFile.sha, env);

          return jsonResponse({ success: true, commit: result.commit });
        }

        // Upload Thumbnail
        if (url.pathname === '/api/posts/upload-thumbnail' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug || !body.imageBase64) {
            return errorResponse('Missing slug or imageBase64', 400);
          }
          const rawBase64 = body.imageBase64.replace(/^data:image\/\w+;base64,/, '');
          const filename = `${body.slug}.webp`;
          const filePath = `src/assets/post-thumbnails/${filename}`;

          // Check if exists
          const existing = await getGitHubFile(filePath, env);
          const sha = existing ? existing.sha : undefined;

          // Also ensure page template has thumbnail import
          const pagePath = `src/pages/posts/${body.slug}.astro`;
          const pageFile = await getGitHubFile(pagePath, env);
          let pageUpdated = false;
          let updatedPageContent = '';
          let pageSha = undefined;

          if (pageFile && !pageFile.content.includes('import thumbnail from')) {
            pageSha = pageFile.sha;
            updatedPageContent = pageFile.content.replace(
              `import ArticleBody from '../../articles/${body.slug}.astro';`,
              `import ArticleBody from '../../articles/${body.slug}.astro';\nimport thumbnail from '../../assets/post-thumbnails/${body.slug}.webp';`
            ).replace(
              `<BlogPost`,
              `<BlogPost\n\theroImage={thumbnail}`
            );
            pageUpdated = true;
          }

          if (pageUpdated) {
            // Commit both thumbnail image and page update
            await commitMultipleFiles([
              { path: filePath, content: rawBase64, encoding: 'base64' },
              { path: pagePath, content: updatedPageContent, encoding: 'utf-8' },
            ], `cms: add thumbnail for ${body.slug}`, env);
          } else {
            await putGitHubFile(filePath, rawBase64, `cms: upload thumbnail for ${body.slug}`, sha, env, true);
          }

          return jsonResponse({ success: true, filename });
        }

        // Upload Article Inline Image
        if (url.pathname === '/api/posts/upload-article-image' && request.method === 'POST') {
          const body = await request.json();
          if (!body.slug || !body.imageBase64) {
            return errorResponse('Missing slug or imageBase64', 400);
          }
          const cleanName = (body.filename || 'image').replace(/\.[^/.]+$/, '').replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase();
          const timestamp = Date.now().toString().slice(-6);
          const finalFilename = `${cleanName}-${timestamp}.webp`;
          const filePath = `public/images/posts/${body.slug}/${finalFilename}`;
          const rawBase64 = body.imageBase64.replace(/^data:image\/\w+;base64,/, '');

          await putGitHubFile(filePath, rawBase64, `cms: upload article image ${finalFilename}`, undefined, env, true);
          const publicUrl = `/images/posts/${body.slug}/${finalFilename}`;
          return jsonResponse({ success: true, filename: finalFilename, publicUrl });
        }

        // Mock IDE open
        if (url.pathname === '/api/posts/open' && request.method === 'POST') {
          return jsonResponse({ success: false, message: 'Cloudflare Workerモードではローカルエディタ起動はサポートされていません' });
        }

        // Mock heading sync / image check
        if (url.pathname === '/api/sync-headings' && request.method === 'POST') {
          return jsonResponse({ success: true, message: '同期完了' });
        }
        if (url.pathname === '/api/check-images' && request.method === 'POST') {
          return jsonResponse({ success: true, message: '整合性チェック完了' });
        }

        // Media List
        if (url.pathname === '/api/media/list' && request.method === 'GET') {
          const branch = env.GITHUB_BRANCH || 'main';
          const treeRes = await callGitHub(`/git/trees/${branch}?recursive=1`, env);
          if (!treeRes.ok) {
            return errorResponse(`Failed to fetch git tree: ${await treeRes.text()}`, 500);
          }
          const treeData = await treeRes.json();
          const images = (treeData.tree || [])
            .filter(item => item.type === 'blob' && item.path.startsWith('public/images/') && /\.(webp|png|jpg|jpeg|gif|svg|avif)$/i.test(item.path))
            .map(item => {
              const urlPath = item.path.replace(/^public/, '');
              const filename = item.path.split('/').pop();
              const postsMatch = urlPath.match(/^\/images\/posts\/([^/]+)\//);
              return {
                filename,
                url: urlPath,
                slug: postsMatch ? postsMatch[1] : null,
                size: item.size || 0,
                sha: item.sha,
                isUnused: false,
              };
            });

          return jsonResponse({
            images,
            totalCount: images.length,
            totalSize: images.reduce((sum, img) => sum + img.size, 0),
            unusedCount: 0,
          });
        }

        // Delete Media Asset
        if (url.pathname === '/api/media/delete' && request.method === 'POST') {
          const body = await request.json();
          // 削除できるのは public/images 配下の画像だけ
          if (typeof body.url !== 'string' || !body.url.startsWith('/images/') ||
              !/\.(webp|png|jpe?g|gif|svg|avif)$/i.test(body.url) || !isSafeAssetPath(body.url.slice(1))) {
            return errorResponse('Missing or invalid image url', 400);
          }

          const filePath = 'public' + body.url;
          const branch = env.GITHUB_BRANCH || 'main';
          const fileRes = await callGitHub(`/contents/${filePath}?ref=${branch}`, env);
          if (!fileRes.ok) {
            return errorResponse(`File not found on GitHub: ${filePath}`, 404);
          }
          const fileData = await fileRes.json();
          const result = await deleteGitHubFile(filePath, `cms: delete media ${filePath}`, fileData.sha, env);
          return jsonResponse({ success: true, deletedPath: body.url, result });
        }

        // カテゴリの親子関係
        if (url.pathname === '/api/categories' && request.method === 'GET') {
          const file = await getGitHubFile(CATEGORIES_PATH, env);
          return jsonResponse({ parents: parseCategoryParents(file?.content) });
        }
        if (url.pathname === '/api/categories' && request.method === 'POST') {
          const body = await request.json();
          const result = validateCategoryParents(body?.parents);
          if (result.error) return errorResponse(result.error, 400);
          await saveGitHubText(CATEGORIES_PATH, serializeCategoryParents(result.parents), 'cms: update categories', env);
          return jsonResponse({ success: true, parents: result.parents });
        }

        // サイドバーのプロフィール
        if (url.pathname === '/api/profile' && request.method === 'GET') {
          const file = await getGitHubFile(PROFILE_PATH, env);
          return jsonResponse(parseProfile(file?.content));
        }
        if (url.pathname === '/api/profile' && request.method === 'POST') {
          const result = validateProfile(await request.json());
          if (result.error) return errorResponse(result.error, 400);
          await saveGitHubText(PROFILE_PATH, serializeProfile(result.profile), 'cms: update profile', env);
          return jsonResponse({ success: true, ...result.profile });
        }

        // 下書き記事の削除（対象の確認）
        if (url.pathname === '/api/posts/delete-plan' && request.method === 'GET') {
          const plan = await planPostDeletion(url.searchParams.get('slug'), env);
          if (plan.error) return errorResponse(plan.error, plan.status);
          return jsonResponse({ files: plan.files, keptImages: plan.keptImages, linkedFrom: plan.linkedFrom });
        }

        // 下書き記事の削除（一覧の項目とファイルを1回のコミットで消す）
        if (url.pathname === '/api/posts/delete' && request.method === 'POST') {
          const body = await request.json();
          if (body.confirmSlug !== body.slug) return errorResponse('確認のslugが一致しません', 400);
          const plan = await planPostDeletion(body.slug, env);
          if (plan.error) return errorResponse(plan.error, plan.status);
          const changes = [
            { path: POSTS_META_PATH, content: plan.metaText },
            ...plan.files.map((filePath) => ({ path: filePath, delete: true })),
          ];
          await commitMultipleFiles(changes, `cms: delete post ${body.slug}`, env, plan.headSha);
          return jsonResponse({ success: true, deleted: plan.files });
        }

        return errorResponse('API Not Found: ' + url.pathname, 404);
      } catch (err) {
        return errorResponse(err.message, 500);
      }
    }

    // 7. Serve static frontend assets (via Assets binding)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('stellorbit CMS Worker is active. (Static assets binding pending)', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};
