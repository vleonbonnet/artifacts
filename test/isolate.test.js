import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import AdmZip from 'adm-zip';

import { afterSlug, createOutside, shimPage, splitOpenPath } from '../lib/isolate.js';
import { startServer } from './helpers/server.js';

const DOCUMENT = { 'sec-fetch-dest': 'document', accept: 'text/html' };
const OUTSIDE = { 'x-outside': '1' };

// fetch() refuses to send Sec-Fetch-Dest and Cookie, which these rules read.
function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    }).on('error', reject);
  });
}
const cookies = (res) => (res.headers['set-cookie'] || []).map((c) => c.split(';')[0]).join('; ');

async function start(t, env) {
  const srv = await startServer({ ISOLATE_ARTIFACTS: '1', OUTSIDE_HEADER: 'X-Outside', ...env });
  t.after(() => srv.stop());
  const page = async (body) => (await srv.api('POST', '/api/artifacts', { type: 'html', content: '<!doctype html><p>hello', ...body })).json();
  const site = async (query) => {
    const zip = new AdmZip();
    zip.addFile('index.html', Buffer.from('<!doctype html><script src=app.js></script>'));
    zip.addFile('app.js', Buffer.from('1'));
    zip.addFile('guide.pdf', Buffer.from('%PDF-1.4'));
    zip.addFile('404.html', Buffer.from('<!doctype html><p>gone'));
    return (await srv.api('POST', `/api/artifacts/zip?${query}`, zip.toBuffer(), { 'Content-Type': 'application/zip' })).json();
  };
  return { srv, page, site };
}

test('a key in the path is split off, and nothing else is', () => {
  assert.deepEqual(splitOpenPath('/~open.a.b-_/two.html?x=1'), { token: 'a.b-_', rest: '/two.html?x=1' });
  assert.deepEqual(splitOpenPath('/~open.ab?raw=1'), { token: 'ab', rest: '/?raw=1' });
  for (const url of ['/', '/x/~open.ab/', '/~open./', '/~opened.ab/']) assert.equal(splitOpenPath(url), null);
  assert.equal(afterSlug('/a/site/x/y.html?q=/z'), '/x/y.html?q=/z');
  assert.equal(afterSlug('/a/site?raw=1'), '?raw=1');
});

test('the stand-in goes after the doctype and keeps every byte of the page', () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<!doctype html>'), Buffer.from([0xe9, 0xff])]);
  const out = shimPage(bytes);
  assert.equal(out.subarray(0, 23).toString(), '<!doctype html><script>');
  assert.deepEqual([...out.subarray(-2)], [0xe9, 0xff]);
});

test('a header name that no proxy can send stops the server', () => {
  assert.throws(() => createOutside('x outside'), /OUTSIDE_HEADER/);
  assert.equal(createOutside('').isOutside({ headers: { '': '1' } }), false);
});

test('every uploaded page runs in the sandbox, and a PDF and our own pages do not', async (t) => {
  const { srv, page, site } = await start(t);
  const sandboxed = async (path) => /; sandbox allow-scripts/.test((await get(srv.base + path)).headers['content-security-policy']);
  await page({ slug: 'one-html', visibility: 'public' });
  await page({ slug: 'one-md', visibility: 'public', type: 'md', content: '# hi' });
  await page({ slug: 'one-jsx', visibility: 'public', type: 'jsx', content: 'export default () => <p>hi</p>' });
  await site('slug=one-site&visibility=public');
  for (const path of ['one-html?raw=1', 'one-md?raw=1', 'one-jsx?raw=1', 'one-site/?raw=1', 'one-site/index.html', 'one-site/app.js', 'one-site/missing']) {
    assert.equal(await sandboxed(`/a/${path}`), true, path);
  }
  for (const path of ['one-site/guide.pdf', 'one-html']) assert.equal(await sandboxed(`/a/${path}`), false, path);
  assert.match((await get(`${srv.base}/a/one-html`)).body, /<iframe[^>]* sandbox="allow-scripts/);
  assert.equal((await get(`${srv.base}/a/one-site/app.js`)).headers['access-control-allow-origin'], '*');
});

test('a locked website opens its files with the key in the path, for that site only', async (t) => {
  const { srv, page, site } = await start(t);
  const { url } = await site('slug=locked-site');
  await page({ slug: 'other-page' });
  const cookie = cookies(await get(url, DOCUMENT));
  const sent = await get(`${srv.base}/a/locked-site/index.html?x=1`, { ...DOCUMENT, cookie });
  assert.equal(sent.status, 302);
  assert.match(sent.headers.location, /^\/a\/locked-site\/~open\.[^/]+\/index\.html\?x=1$/);
  const key = sent.headers.location.split('/')[3];
  assert.equal((await get(`${srv.base}/a/locked-site/${key}/app.js`)).body, '1');
  assert.equal((await get(`${srv.base}/a/locked-site/app.js`)).status, 404);
  assert.equal((await get(`${srv.base}/a/other-page/${key}/?raw=1`)).status, 404);
  assert.equal((await get(`${srv.base}/a/locked-site/${key}x/app.js`)).status, 404);
  assert.equal((await get(`${srv.base}/a/locked-site/${key}x/index.html`, DOCUMENT)).headers.location, '/a/locked-site/index.html');
  await srv.api('PATCH', '/api/artifacts/locked-site', { rotateToken: true });
  assert.equal((await get(`${srv.base}/a/locked-site/${key}/app.js`)).status, 404);
});

test('a private file is missing from outside, whatever the request brings', async (t) => {
  const { srv, page, site } = await start(t);
  const { url, revision } = await page({ slug: 'my-private' });
  const { url: siteUrl } = await site('slug=my-site');
  const missing = await get(`${srv.base}/a/not-there`, { ...DOCUMENT, ...OUTSIDE });
  const cookie = cookies(await get(url, DOCUMENT));
  const siteCookie = cookies(await get(siteUrl, DOCUMENT));
  const key = (await get(`${srv.base}/a/my-site/index.html`, { ...DOCUMENT, cookie: siteCookie })).headers.location;
  assert.equal((await get(`${srv.base}/a/my-private?raw=1`, { cookie })).status, 200);
  const pin = await (await srv.api('POST', '/api/artifacts/my-private/pins', { expectedRevision: revision })).json();
  const pinUrl = pin.url;
  assert.equal((await get(pinUrl, DOCUMENT)).status, 302);
  for (const [address, sent] of [[url], [url.split('?')[0], { cookie }], [siteUrl], [srv.base + key], [`${srv.base}/a/my-private/source`, { cookie }], [pinUrl]]) {
    const res = await get(address, { ...DOCUMENT, ...OUTSIDE, ...sent });
    assert.equal(res.status, 404, address);
    assert.equal(res.body, missing.body, address);
    assert.equal(cookies(res), '', address);
  }
});

test('a flip to public opens the same address outside, and a flip back closes it', async (t) => {
  const { srv, page } = await start(t);
  const { url } = await page({ slug: 'flip-me' });
  const outside = async () => (await get(url, { ...DOCUMENT, ...OUTSIDE })).status;
  assert.equal(await outside(), 404);
  await srv.api('PATCH', '/api/artifacts/flip-me', { visibility: 'public' });
  assert.equal(await outside(), 200);
  await srv.api('PATCH', '/api/artifacts/flip-me', { visibility: 'private' });
  assert.equal(await outside(), 404);
});

test('a password page still asks and opens from outside', async (t) => {
  const { srv, page } = await start(t);
  await page({ slug: 'with-password', visibility: 'password', password: 'open sesame' });
  assert.equal((await get(`${srv.base}/a/with-password`, { ...DOCUMENT, ...OUTSIDE })).status, 401);
  const unlock = await fetch(`${srv.base}/a/with-password/unlock`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...OUTSIDE }, body: JSON.stringify({ password: 'open sesame' }),
  });
  assert.ok(unlock.ok);
  const cookie = unlock.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
  assert.equal((await get(`${srv.base}/a/with-password`, { ...DOCUMENT, ...OUTSIDE, cookie })).status, 200);
});

test('without the settings nothing changes', async (t) => {
  const { srv, page } = await start(t, { ISOLATE_ARTIFACTS: '', OUTSIDE_HEADER: '' });
  const { url } = await page({ slug: 'plain-page' });
  const cookie = cookies(await get(url, { ...DOCUMENT, ...OUTSIDE }));
  const res = await get(`${srv.base}/a/plain-page?raw=1`, { ...OUTSIDE, cookie });
  assert.equal(res.status, 200);
  assert.doesNotMatch(res.headers['content-security-policy'], /sandbox/);
  assert.doesNotMatch(res.body, /sessionStorage/);
});
