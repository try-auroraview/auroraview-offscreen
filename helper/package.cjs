'use strict';

// A separate, nonpersistent session owns one in-memory snapshot of a package.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const SCHEME = 'auroraview';
const ROOT = 'auroraview://app/';
const ENTRY = ROOT + '__host__.html';
const START = ROOT + '__host__.mjs';
const LIMIT = 128 * 1024 * 1024;
const TYPES = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.otf': 'font/otf', '.wasm': 'application/wasm',
};
const POLICY = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; " +
  "frame-ancestors 'none'; connect-src 'none'; object-src 'none'";

function packagePath(name) {
  if (typeof name !== 'string' || name.length > 512 || /^__host__\.(?:html|mjs)$/i.test(name)) {
    throw new Error('invalid package path');
  }
  const parts = name.split('/');
  if (parts.some(part => !/^[a-zA-Z0-9_@+-][a-zA-Z0-9_@+., -]*$/.test(part) ||
      /[ .]$/.test(part) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) {
    throw new Error('invalid package path');
  }
  return parts;
}

async function checkedBytes(root, parts, remaining) {
  const file = path.join(root, ...parts);
  const resolved = await fs.realpath(file);
  if (resolved !== file || !(await fs.lstat(file)).isFile()) throw new Error('invalid package member');
  const handle = await fs.open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > remaining) throw new Error('package exceeds byte budget');
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const {bytesRead} = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new Error('package changed during read');
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== data.length) throw new Error('package changed during read');
    return data;
  } finally { await handle.close(); }
}

async function readPackage(spec) {
  if (!spec || typeof spec.root !== 'string' || !path.isAbsolute(spec.root) ||
      /^[\\/]{2}/.test(spec.root) || typeof spec.document !== 'string' ||
      !spec.document || typeof spec.startup !== 'string' || !spec.startup ||
      !spec.assets || typeof spec.assets !== 'object' || Array.isArray(spec.assets)) {
    throw new Error('invalid package specification');
  }
  const files = Object.entries(spec.assets);
  if (!files.length || files.length > 4096) throw new Error('invalid package asset count');
  const root = await fs.realpath(spec.root);
  if (root !== path.resolve(spec.root)) throw new Error('package root must be canonical');
  const seen = new Set();
  const verified = new Map([
    [ENTRY, {data: Buffer.from(spec.document), type: 'text/html; charset=utf-8'}],
    [START, {data: Buffer.from(spec.startup), type: 'text/javascript; charset=utf-8'}],
  ]);
  let remain = LIMIT;
  for (const [name, expected] of files) {
    const parts = packagePath(name);
    if (seen.has(name.toLowerCase()) || typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
      throw new Error('ambiguous or unpinned package asset');
    }
    seen.add(name.toLowerCase());
    const data = await checkedBytes(root, parts, remain);
    if (createHash('sha256').update(data).digest('hex') !== expected) {
      throw new Error('package asset verification failed');
    }
    remain -= data.length;
    // License files and the original index are checked but are not navigable.
    const type = TYPES[path.extname(name).toLowerCase()];
    if (type) verified.set(new URL(ROOT + parts.join('/')).href, {data, type});
  }
  return verified;
}

function serve(verified, request) {
  const asset = verified.get(request.url);
  if (!asset || request.method !== 'GET') return new Response(null, {status: 404});
  return new Response(asset.data, { headers: {
    'Content-Type': asset.type, 'Content-Security-Policy': POLICY,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
  } });
}

async function mount(session, spec) {
  const verified = await readPackage(spec);
  const partition = session.fromPartition('av-' + randomUUID(), {cache:false});
  partition.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', event => event.preventDefault());
  partition.webRequest.onBeforeRequest((details, answer) => {
    const image = details.resourceType === 'image' && /^(blob:|data:image\/)/.test(details.url);
    answer({cancel: !image && !verified.has(details.url)});
  });
  partition.protocol.handle(SCHEME, request => serve(verified, request));
  return {session: partition, dispose() {
    verified.clear();
    partition.protocol.unhandle(SCHEME);
    partition.webRequest.onBeforeRequest(null);
  }};
}

function trustedFrame(contents, event) {
  const frame = event.senderFrame;
  return frame != null && frame === contents.mainFrame && frame.url === ENTRY && contents.getURL() === ENTRY;
}

module.exports = { SCHEME, ENTRY, START, readPackage, serve, mount, trustedFrame };
