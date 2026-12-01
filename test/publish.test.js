import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeEnv } from './helpers.js';
import { ensureSchema } from '../src/db.js';
import { callTool, TOOLS } from '../src/tools.js';
import { cleanupPresentations, toBase64, PRESENTATION_FILE_RE } from '../src/publish.js';
import worker from '../src/index.js';

const FILE = '709-40th-ave-east-moline-6uejjz.html';
const PAGE = '<!doctype html>\n<html lang="en"><head><meta name="robots" content="noindex, nofollow, noarchive"><title>709 40th Ave — Listing Presentation</title></head><body>Déjà vu – 3% ✓</body></html>';

// Fake GitHub Contents API holding files in memory.
function fakeGitHub() {
  const files = new Map();
  const calls = [];
  let n = 0;
  const fetch = async (url, init) => {
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname.replace(/^\/repos\/[^/]+\/[^/]+\/contents\//, ''));
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path, auth: init.headers.Authorization, body, repo: u.pathname.split('/').slice(2, 4).join('/') });
    const res = (status, obj) => new Response(obj ? JSON.stringify(obj) : null, { status });
    if (init.headers.Authorization !== 'Bearer gh-test-token') return res(401, { message: 'Bad credentials' });
    const cur = files.get(path);
    if (init.method === 'GET') return cur ? res(200, { sha: cur.sha, path }) : res(404, { message: 'Not Found' });
    if (init.method === 'PUT') {
      if (cur && body.sha !== cur.sha) return res(409, { message: 'sha mismatch' });
      if (!cur && body.sha) return res(422, { message: 'sha given for new file' });
      const sha = 'sha' + ++n;
      files.set(path, { sha, content: body.content, message: body.message });
      return res(cur ? 200 : 201, { content: { sha, path } });
    }
    if (init.method === 'DELETE') {
      if (!cur || body.sha !== cur.sha) return res(409, { message: 'sha mismatch' });
      files.delete(path);
      return res(200, { commit: {} });
    }
    return res(405);
  };
  return { files, calls, fetch };
}

async function setup(extra) {
  const env = makeEnv(Object.assign({ GITHUB_TOKEN: 'gh-test-token', ADMIN_AGENTS: 'pete' }, extra || {}));
  await ensureSchema(env.DB);
  return { env, gh: fakeGitHub() };
}

test('publish tools are listed for the connector', () => {
  for (const t of ['publish_presentation', 'unpublish_presentation', 'list_presentations']) assert.ok(TOOLS.some((x) => x.name === t), t);
});

test('file names must match what the Portal makes', () => {
  assert.ok(PRESENTATION_FILE_RE.test(FILE));
  for (const bad of ['index.html', 'CNAME', 'robots.txt', '../x-abcdef.html', 'a/b-abcdef.html', '709-40th-ave.html', '709-40th-ave-abc0ef.html']) assert.ok(!PRESENTATION_FILE_RE.test(bad), bad);
});

test('publishes a new presentation to the repo and returns the client link', async () => {
  const { env, gh } = await setup();
  const r = await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE, address: '709 40th Ave, East Moline' }, gh.fetch, 'bobbie');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.url, 'https://present.listforthree.com/709-40th-ave-east-moline-6uejjz');
  assert.equal(r.updated, false);
  assert.equal(r.source, undefined, 'no MLS attribution on publishing results');
  const put = gh.calls.find((c) => c.method === 'PUT');
  assert.equal(put.repo, 'petevoss56/listforthree-presentations');
  assert.equal(put.path, FILE);
  assert.equal(put.body.branch, 'main');
  assert.match(put.body.message, /^Publish .* \(bobbie\)$/);
  assert.equal(Buffer.from(gh.files.get(FILE).content, 'base64').toString('utf8'), PAGE, 'UTF-8 content survives base64');
  const row = await env.DB.prepare('SELECT agent, address FROM presentations WHERE file = ?').bind(FILE).first();
  assert.deepEqual({ ...row }, { agent: 'bobbie', address: '709 40th Ave, East Moline' });
});

test('publishing again updates the same file', async () => {
  const { env, gh } = await setup();
  await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'bobbie');
  const r = await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE.replace('Déjà', 'Again') }, gh.fetch, 'bobbie');
  assert.equal(r.ok, true);
  assert.equal(r.updated, true);
  const puts = gh.calls.filter((c) => c.method === 'PUT');
  assert.equal(puts.length, 2);
  assert.ok(puts[1].body.sha, 'update sends the current sha');
  assert.match(puts[1].body.message, /^Update /);
});

test('refuses pages that are not Portal presentations, bad names, and missing setup', async () => {
  const { env, gh } = await setup();
  assert.match((await callTool(env, 'publish_presentation', { filename: 'index.html', html: PAGE }, gh.fetch, 'pete')).error, /not a presentation file name/);
  assert.match((await callTool(env, 'publish_presentation', { filename: FILE, html: '<html>hi</html>' }, gh.fetch, 'pete')).error, /Listing Portal presentation/);
  const { env: env2 } = await setup({ GITHUB_TOKEN: '' });
  assert.match((await callTool(env2, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'pete')).error, /GITHUB_TOKEN/);
  assert.equal(gh.calls.length, 0, 'nothing sent to GitHub');
});

test('explains a bad GitHub token', async () => {
  const { env, gh } = await setup({ GITHUB_TOKEN: 'wrong' });
  const r = await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'pete');
  assert.match(r.error, /rejected the publishing token/);
});

test("agents can't overwrite or remove another agent's presentation; the broker can", async () => {
  const { env, gh } = await setup();
  await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'bobbie');
  assert.match((await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'penny')).error, /Another agent/);
  assert.match((await callTool(env, 'unpublish_presentation', { filename: FILE }, gh.fetch, 'penny')).error, /Only the agent/);
  const r = await callTool(env, 'unpublish_presentation', { filename: FILE }, gh.fetch, 'pete');
  assert.equal(r.ok, true);
  assert.equal(r.removed, true);
  assert.equal(gh.files.has(FILE), false);
});

test('list shows your own live presentations; the broker can see all', async () => {
  const { env, gh } = await setup();
  await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'bobbie');
  await callTool(env, 'publish_presentation', { filename: '222-w-james-st-walcott-k7m2qp.html', html: PAGE }, gh.fetch, 'pete');
  assert.equal((await callTool(env, 'list_presentations', {}, gh.fetch, 'bobbie')).count, 1);
  assert.equal((await callTool(env, 'list_presentations', { all: true }, gh.fetch, 'bobbie')).count, 1, 'all=true is broker-only');
  const all = await callTool(env, 'list_presentations', { all: true }, gh.fetch, 'pete');
  assert.equal(all.count, 2);
  assert.ok(all.results[0].remove_after);
});

test('daily cleanup removes presentations older than PRESENTATIONS_MAX_DAYS', async () => {
  const { env, gh } = await setup({ PRESENTATIONS_MAX_DAYS: '90' });
  await callTool(env, 'publish_presentation', { filename: FILE, html: PAGE }, gh.fetch, 'bobbie');
  await callTool(env, 'publish_presentation', { filename: '222-w-james-st-walcott-k7m2qp.html', html: PAGE }, gh.fetch, 'pete');
  const old = new Date(Date.now() - 91 * 864e5).toISOString();
  await env.DB.prepare('UPDATE presentations SET updated_at = ? WHERE file = ?').bind(old, FILE).run();
  const r = await cleanupPresentations(env, gh.fetch);
  assert.deepEqual(r, { checked: 1, removed: 1, errors: [] });
  assert.equal(gh.files.has(FILE), false);
  assert.equal(gh.files.has('222-w-james-st-walcott-k7m2qp.html'), true);
  const row = await env.DB.prepare('SELECT removed_by FROM presentations WHERE file = ?').bind(FILE).first();
  assert.equal(row.removed_by, 'cleanup');
  const del = gh.calls.find((c) => c.method === 'DELETE');
  assert.match(del.body.message, /automatic cleanup/);
});

test('publish works through the MCP connector and logs the agent', async () => {
  const { env, gh } = await setup();
  const realFetch = globalThis.fetch;
  globalThis.fetch = gh.fetch;
  try {
    const res = await worker.fetch(new Request('https://x.test/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer chris-key-0123456789abcd' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'publish_presentation', arguments: { filename: FILE, html: PAGE } } }),
    }), env);
    const out = await res.json();
    const payload = JSON.parse(out.result.content[0].text);
    assert.equal(out.result.isError, false);
    assert.equal(payload.published_by, 'chris');
    const log = await env.DB.prepare("SELECT agent, summary FROM usage_log WHERE tool = 'publish_presentation'").first();
    assert.deepEqual({ ...log }, { agent: 'chris', summary: FILE });
  } finally { globalThis.fetch = realFetch; }
});

test('base64 helper handles large pages', () => {
  const big = 'é'.repeat(300000);
  assert.equal(Buffer.from(toBase64(big), 'base64').toString('utf8'), big);
});
