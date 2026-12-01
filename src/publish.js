// Client presentation publishing.
// The Listing Portal builds a client listing presentation as one HTML page; publish_presentation commits it to
// the client-link GitHub repo (GitHub Pages serves it at PRESENTATIONS_BASE_URL/<file name without .html>).
// Agents never need a GitHub account: the Worker commits with one fine-grained token (secret GITHUB_TOKEN) that can
// only read/write that one repo. Every publish is logged with the agent's key name, and presentations older than
// PRESENTATIONS_MAX_DAYS are removed by a daily cleanup (MLS GRID license: client pages are temporary).

// File names come from the Portal: address words + "-" + a 6-character random code, e.g. 709-40th-ave-east-moline-6uejjz.html
export const PRESENTATION_FILE_RE = /^(?:[a-z0-9]+-){1,30}[a-z2-9]{6}\.html$/;
export const MAX_PRESENTATION_BYTES = 5 * 1024 * 1024;

export const PRESENTATION_SCHEMA = `CREATE TABLE IF NOT EXISTS presentations (
  file TEXT PRIMARY KEY, agent TEXT, address TEXT, bytes INTEGER,
  published_at TEXT, updated_at TEXT, removed_at TEXT, removed_by TEXT)`;

export function publishConfig(env) {
  const days = Number(env.PRESENTATIONS_MAX_DAYS);
  return {
    token: env.GITHUB_TOKEN || '',
    repo: env.PRESENTATIONS_REPO || 'petevoss56/listforthree-presentations',
    branch: env.PRESENTATIONS_BRANCH || 'main',
    baseUrl: String(env.PRESENTATIONS_BASE_URL || 'https://present.listforthree.com').replace(/\/+$/, ''),
    maxDays: isNaN(days) || days <= 0 ? 90 : days,
    admins: (env.ADMIN_AGENTS || 'pete').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  };
}

const enc = new TextEncoder();
export function toBase64(str) {
  const bytes = enc.encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function gh(cfg, method, path, body, fetchImpl) {
  const f = fetchImpl || fetch;
  const res = await f(`https://api.github.com/repos/${cfg.repo}/contents/${encodeURIComponent(path)}` + (method === 'GET' ? `?ref=${encodeURIComponent(cfg.branch)}` : ''), {
    method,
    headers: {
      Authorization: 'Bearer ' + cfg.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': '3pct-listing-mls', ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  return { status: res.status, data };
}

async function currentSha(cfg, file, fetchImpl) {
  const r = await gh(cfg, 'GET', file, null, fetchImpl);
  if (r.status === 200 && r.data && r.data.sha) return r.data.sha;
  if (r.status === 404) return null;
  throw new Error(ghError(r));
}

function ghError(r) {
  if (r.status === 401) return 'GitHub rejected the publishing token (GITHUB_TOKEN). It may have expired; make a new one and update the secret.';
  if (r.status === 403) return 'GitHub refused the change. Check that the publishing token has Contents: Read and write on the presentations repo.';
  if (r.status === 404) return 'GitHub could not find the presentations repo. Check PRESENTATIONS_REPO and that the token can see that repo.';
  return `GitHub error ${r.status}${r.data && r.data.message ? ': ' + r.data.message : ''}`;
}

const urlFor = (cfg, file) => cfg.baseUrl + '/' + file.replace(/\.html$/, '');
const isAdmin = (cfg, agent) => cfg.admins.includes(String(agent || '').toLowerCase());

function checkFile(file) {
  file = String(file || '').trim().toLowerCase();
  if (!PRESENTATION_FILE_RE.test(file)) return { error: 'That is not a presentation file name. Use the file name the Listing Portal gives, e.g. 709-40th-ave-east-moline-6uejjz.html.' };
  return { file };
}

export async function publishPresentation(env, a, agent, fetchImpl) {
  try { return await publishInner(env, a, agent, fetchImpl); } catch (e) { return { error: e.message }; }
}
async function publishInner(env, a, agent, fetchImpl) {
  const cfg = publishConfig(env);
  if (!cfg.token) return { error: 'Publishing is not set up yet: add the GITHUB_TOKEN secret to the Worker.' };
  const c = checkFile(a.filename); if (c.error) return c;
  const html = typeof a.html === 'string' ? a.html : '';
  if (!/^\s*<!doctype html/i.test(html) || !/name="robots" content="noindex/i.test(html)) return { error: 'The page must be a Listing Portal presentation (full HTML page marked noindex).' };
  const bytes = enc.encode(html).length;
  if (bytes > MAX_PRESENTATION_BYTES) return { error: `The page is ${Math.round(bytes / 1024)} KB; the limit is ${MAX_PRESENTATION_BYTES / 1024 / 1024} MB. Use a smaller agent photo.` };

  const db = env.DB;
  const prev = await db.prepare('SELECT agent, published_at, removed_at FROM presentations WHERE file = ?').bind(c.file).first();
  if (prev && prev.agent && prev.agent !== agent && !isAdmin(cfg, agent)) return { error: 'Another agent published a presentation with this link. Click "New link" in the Portal and publish again.' };

  const message = `${prev && !prev.removed_at ? 'Update' : 'Publish'} ${c.file} (${agent})`;
  let res;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sha = await currentSha(cfg, c.file, fetchImpl);
    res = await gh(cfg, 'PUT', c.file, { message, content: toBase64(html), branch: cfg.branch, ...(sha ? { sha } : {}) }, fetchImpl);
    if (res.status === 200 || res.status === 201) break;
    if (res.status !== 409 && res.status !== 422) break; // 409/422: the file changed between read and write; read again once
  }
  if (res.status !== 200 && res.status !== 201) return { error: ghError(res) };

  const now = new Date().toISOString();
  await db.prepare(`INSERT INTO presentations (file, agent, address, bytes, published_at, updated_at, removed_at, removed_by)
    VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
    ON CONFLICT(file) DO UPDATE SET agent = COALESCE(presentations.agent, excluded.agent), address = excluded.address, bytes = excluded.bytes,
      updated_at = excluded.updated_at, removed_at = NULL, removed_by = NULL,
      published_at = CASE WHEN presentations.removed_at IS NULL THEN presentations.published_at ELSE excluded.published_at END`)
    .bind(c.file, agent, String(a.address || '').slice(0, 200) || null, bytes, now, now).run();
  const removeAfter = new Date(Date.now() + cfg.maxDays * 864e5).toISOString().slice(0, 10);
  return {
    ok: true, url: urlFor(cfg, c.file), file: c.file, updated: !!(prev && !prev.removed_at), published_by: agent, published_at: now,
    remove_after: removeAfter,
    note: `Live in about a minute. It will be removed automatically after ${removeAfter} (${cfg.maxDays} days) unless it is published again.`,
  };
}

export async function unpublishPresentation(env, a, agent, fetchImpl, opts) {
  try { return await unpublishInner(env, a, agent, fetchImpl, opts); } catch (e) { return { error: e.message }; }
}
async function unpublishInner(env, a, agent, fetchImpl, opts) {
  const cfg = publishConfig(env);
  if (!cfg.token) return { error: 'Publishing is not set up yet: add the GITHUB_TOKEN secret to the Worker.' };
  const c = checkFile(a.filename); if (c.error) return c;
  const db = env.DB;
  const row = await db.prepare('SELECT agent FROM presentations WHERE file = ?').bind(c.file).first();
  const system = opts && opts.system;
  if (!system && row && row.agent && row.agent !== agent && !isAdmin(cfg, agent)) return { error: 'Only the agent who published it (or the broker) can remove this presentation.' };
  const sha = await currentSha(cfg, c.file, fetchImpl);
  if (sha) {
    const r = await gh(cfg, 'DELETE', c.file, { message: `Remove ${c.file} (${system ? 'automatic cleanup' : agent})`, sha, branch: cfg.branch }, fetchImpl);
    if (r.status !== 200) return { error: ghError(r) };
  }
  await db.prepare('UPDATE presentations SET removed_at = ?, removed_by = ? WHERE file = ?').bind(new Date().toISOString(), system ? 'cleanup' : agent, c.file).run();
  return { ok: true, file: c.file, removed: !!sha, note: sha ? 'Removed. The link stops working within a few minutes.' : 'That presentation was not on the site.' };
}

export async function listPresentations(env, a, agent) {
  const cfg = publishConfig(env);
  const all = !!(a && a.all) && isAdmin(cfg, agent);
  const rows = ((await env.DB.prepare(`SELECT file, agent, address, published_at, updated_at FROM presentations
    WHERE removed_at IS NULL ${all ? '' : 'AND agent = ?'} ORDER BY updated_at DESC LIMIT 200`).bind(...(all ? [] : [agent])).all()).results) || [];
  return {
    count: rows.length, scope: all ? 'all agents' : agent,
    results: rows.map((r) => ({
      url: urlFor(cfg, r.file), file: r.file, address: r.address, agent: r.agent, published_at: r.published_at, updated_at: r.updated_at,
      remove_after: new Date(new Date(r.updated_at).getTime() + cfg.maxDays * 864e5).toISOString().slice(0, 10),
    })),
  };
}

/** Daily cleanup: removes presentations not republished within PRESENTATIONS_MAX_DAYS. */
export async function cleanupPresentations(env, fetchImpl) {
  const cfg = publishConfig(env);
  if (!cfg.token) return { skipped: 'no GITHUB_TOKEN' };
  const cutoff = new Date(Date.now() - cfg.maxDays * 864e5).toISOString();
  const rows = ((await env.DB.prepare('SELECT file FROM presentations WHERE removed_at IS NULL AND updated_at < ? ORDER BY updated_at LIMIT 50').bind(cutoff).all()).results) || [];
  const out = { checked: rows.length, removed: 0, errors: [] };
  for (const r of rows) {
    const x = await unpublishPresentation(env, { filename: r.file }, 'cleanup', fetchImpl, { system: true });
    if (x.error) out.errors.push(`${r.file}: ${x.error}`); else out.removed++;
  }
  return out;
}
