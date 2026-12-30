// Live pages that run apart from each other, and private files that stay inside.
//
// Every page shares one address, so a script in one of them can read any other page that the same
// browser has unlocked. With ISOLATE_ARTIFACTS=1 an uploaded page runs in the sandbox that a pinned
// copy already has (lib/pin-frame.js). It gets an origin of its own and reads nothing but itself.
//
// Such a page sends no cookie, so a private website could not load its own files. Its address
// carries a key in the path instead, which every relative address in the site keeps:
// /a/<slug>/~open.<key>/style.css. The key opens that one file or site for a few hours.
//
// OUTSIDE_HEADER names a header that a proxy adds to requests from the internet. A private file is
// missing for those, whatever key or cookie they bring.
import { runsApart, withStorageShim } from './pin-frame.js';

export const OPEN_TTL_MS = 6 * 60 * 60 * 1000;

const OPEN_PATH = /^\/~open\.([\w.~-]+)(?=[/?]|$)/;

// `url` is what follows /a/<slug>. Null when it holds no key.
export function splitOpenPath(url) {
  const found = OPEN_PATH.exec(url);
  if (!found) return null;
  const rest = url.slice(found[0].length);
  return { token: found[1], rest: rest.startsWith('/') ? rest : `/${rest}` };
}

export const openPath = (slug, token) => `/a/${slug}/~open.${token}/`;

// What follows /a/<slug> in the address a request came with.
export const afterSlug = (originalUrl) => /^\/[^/?]*\/[^/?]*([^]*)$/.exec(originalUrl)?.[1] ?? '';

// A website is uploaded script too. Only a pinned copy never holds one.
export const isolates = (type) => runsApart(type) || type === 'zip';

const LOADS_A_PAGE = new Set(['document', 'iframe', 'frame', 'embed', 'object']);
export const loadsAPage = (req) => LOADS_A_PAGE.has(req.get('sec-fetch-dest'));

// Works on the bytes, so that a page in another encoding keeps every one of them.
export function shimPage(bytes) {
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return Buffer.from(withStorageShim(bytes.toString('latin1', start)), 'latin1');
}

export function createOutside(header) {
  const name = (header || '').trim().toLowerCase();
  if (name && !/^[a-z0-9-]+$/.test(name)) throw new Error(`OUTSIDE_HEADER must be the name of a header, got "${header}"`);
  const isOutside = (req) => name !== '' && req.headers[name] !== undefined;
  return { isOutside, hides: (req, meta) => meta?.visibility === 'private' && isOutside(req) };
}
