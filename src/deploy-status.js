/**
 * Cloudflare Workers Builds の結果を、GitHub のコミット check-runs から取得する。
 * Worker とローカル版サーバーの両方で使う。
 */

const CLOUDFLARE_APP = 'cloudflare-workers-and-pages';
// これを超えて実行中のままのビルドは、完了通知が届いていないとみなす
const STALLED_AFTER_MS = 15 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 8000;

function deployTargets(env) {
  const branch = env.GITHUB_BRANCH || 'main';
  const owner = env.GITHUB_OWNER || 'stellorbit';
  return [
    { key: 'site', label: '公開サイト', owner, repo: env.GITHUB_REPO || 'stellorbitnet-ver2', branch },
    { key: 'cms', label: 'CMS', owner, repo: env.GITHUB_CMS_REPO || 'stellorbitnet-cms', branch: 'main' },
  ];
}

async function requestCheckRuns(target, token, fetcher) {
  const url = `https://api.github.com/repos/${target.owner}/${target.repo}/commits/${encodeURIComponent(target.branch)}/check-runs?per_page=100`;
  const send = (auth) => fetcher(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'stellorbit-cms',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(auth ? { Authorization: `Bearer ${auth}` } : {}),
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const response = await send(token);
  // 対象は公開リポジトリのため、権限不足のトークンは外して読み直す
  if (token && (response.status === 401 || response.status === 403 || response.status === 404)) return send('');
  return response;
}

function summarize(run, now) {
  if (!run) return { state: 'waiting' };
  const result = {
    sha: String(run.head_sha || '').slice(0, 7),
    startedAt: run.started_at || null,
    completedAt: run.completed_at || null,
    url: run.details_url || run.html_url || null,
  };
  if (run.status !== 'completed') {
    const stalled = now - Date.parse(run.started_at) > STALLED_AFTER_MS;
    return { ...result, state: stalled ? 'stalled' : 'building' };
  }
  return { ...result, state: run.conclusion === 'success' ? 'success' : 'failure' };
}

async function fetchTarget(target, token, fetcher, now) {
  const base = { key: target.key, label: target.label };
  try {
    const response = await requestCheckRuns(target, token, fetcher);
    if (!response.ok) {
      const message = response.status === 403 || response.status === 429
        ? 'GitHub の取得回数の上限に達しました'
        : `GitHub の応答が異常です（${response.status}）`;
      return { ...base, state: 'error', message };
    }
    const data = await response.json();
    const latest = (data.check_runs || [])
      .filter((run) => run.app?.slug === CLOUDFLARE_APP)
      .sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)))[0];
    return { ...base, ...summarize(latest, now) };
  } catch (error) {
    return { ...base, state: 'error', message: error.message };
  }
}

export async function fetchDeployStatus(env, { fetcher = fetch, now = Date.now() } = {}) {
  const token = env.GITHUB_PAT || env.GITHUB_TOKEN || env.PAT || env.GITHUB_ACCESS_TOKEN || '';
  return Promise.all(deployTargets(env).map((target) => fetchTarget(target, token, fetcher, now)));
}
