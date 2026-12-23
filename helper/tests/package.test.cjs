'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { createHash } = require('node:crypto');
const { ENTRY, START, readPackage, serve, trustedFrame, mount } = require('../package.cjs');
const { sendCall, MAX_CALL, validateCommand, encodeMessage } = require('../protocol.cjs');

test('the private launcher honors only a bounded owner startup budget', () => {
  const { startupBudget } = require('../protocol.cjs');
  for (const invalid of [undefined, '', 'abc', '-1', '180001', 'NaN', '2.5']) {
    assert.equal(startupBudget(invalid), 15000);
  }
  assert.equal(startupBudget('60000'), 60000);
  assert.equal(startupBudget('180000'), 180000);
  assert.equal(startupBudget('5000'), 5000);
});

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'av-package-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = Buffer.from('export const version = 1;');
  await fs.writeFile(path.join(root, 'client.js'), data);
  const digest = createHash('sha256').update(data).digest('hex');
  return {root, assets: {'client.js':digest}, document:'<main></main>', startup:'import "./client.js";'};
}

test('verified package serves a fixed snapshot and no unlisted assets', async t => {
  const spec = await fixture(t);
  const resources = await readPackage(spec);
  await fs.writeFile(path.join(spec.root, 'client.js'), 'changed');
  const get = url => serve(resources, {method:'GET',url});
  assert.equal(await get(ENTRY).text(), spec.document);
  assert.equal(await get(START).text(), spec.startup);
  assert.equal(await get('auroraview://app/client.js').text(), 'export const version = 1;');
  assert.match(get(ENTRY).headers.get('Content-Security-Policy'), /connect-src 'none'/);
  assert.equal(get('auroraview://app/missing.js').status, 404);
  assert.equal(get('https://app/client.js').status, 404);
  assert.equal(serve(resources, {url:ENTRY,method:'POST'}).status,404);
  await assert.rejects(readPackage(spec), /verification/);
});

test('allowed URL path characters resolve to their WHATWG URL keys', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'av-package-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const names = ['@scope/pkg.js', 'a+b.js', 'a,b.js', 'a b.js'];
  const assets = {};
  for (const [index, name] of names.entries()) {
    const file = path.join(root, ...name.split('/'));
    await fs.mkdir(path.dirname(file), { recursive: true });
    const data = Buffer.from(`export const id = ${index};`);
    await fs.writeFile(file, data);
    assets[name] = createHash('sha256').update(data).digest('hex');
  }
  const resources = await readPackage({ ...fixtureAssets(assets), root });
  const get = url => serve(resources, { method: 'GET', url });
  for (const [index, name] of names.entries()) {
    const url = new URL('auroraview://app/' + name).href;
    const response = get(url);
    assert.equal(response.status, 200, url);
    assert.equal(await response.text(), `export const id = ${index};`);
  }
});

function fixtureAssets(assets) {
  return { assets, document: '<main></main>', startup: 'import "./@scope/pkg.js";' };
}

test('malformed paths, missing files, collisions and URL fallback are rejected', async t => {
  const spec = await fixture(t);
  const sha = spec.assets['client.js'];
  for (const name of ['../client.js','/client.js','CON.txt','a\\b','a:b','__host__.mjs','__HOST__.mjs','a%2fb','absent.js']) {
    await assert.rejects(readPackage({...spec,assets:{[name]:sha}}));
  }
  await assert.rejects(readPackage({...spec,assets:{'client.js':sha,'CLIENT.JS':sha}}));
  const create = {type:'create',surface_id:'host',generation:1,width:200,height:140,package:spec};
  assert.equal(validateCommand(create),create);
  assert.throws(() => validateCommand({...create,url:'https://example.invalid'}));
  assert.throws(() => validateCommand({...create,html:'other'}));
});

test('a new session is private, denies network and drops its routes on close', async t => {
  const spec = await fixture(t);
  const routes = {};
  let requests;
  const fake = {
    setPermissionRequestHandler(handler) { this.permission = handler; },
    setPermissionCheckHandler(handler) { this.check = handler; },
    on() {},
    webRequest: {onBeforeRequest(handler) { requests = handler; }},
    protocol: {handle(name,handler) { routes[name]=handler; },unhandle(name) { delete routes[name]; }},
  };
  const mounted = await mount({fromPartition(name) { assert.doesNotMatch(name,/^persist:/);return fake; }},spec);
  assert.equal(fake.check(),false);
  fake.permission(null, 'microphone', permitted => assert.equal(permitted,false));
  for (const url of ['https://example.invalid/', 'file:///outside', 'auroraview://app/missing.js']) {
    requests({url}, reply => assert.equal(reply.cancel,true));
  }
  requests({url:ENTRY}, reply => assert.equal(reply.cancel,false));
  const mainFrame = {url:ENTRY};
  const contents = {mainFrame,getURL:()=>ENTRY};
  assert.equal(trustedFrame(contents,{senderFrame:mainFrame}),true);
  assert.equal(trustedFrame(contents,{senderFrame:{url:ENTRY}}),false);
  assert.equal(trustedFrame({...contents,getURL:()=>START},{senderFrame:mainFrame}),false);
  mounted.dispose();
  assert.equal(requests,null);
  assert.deepEqual(routes,{});
});

test('bounded packaged calls carry large parameters outside the control header', () => {
  const calls = [];
  const writer = {send: (header,bytes) => calls.push({header,bytes})};
  const base = {type:'call',surface_id:'a',generation:2,id:'one',method:'assistant.submit'};
  sendCall(writer,{...base,params:{message:'short'}},false);
  assert.equal(calls[0].bytes,undefined);
  const params = {image:Buffer.alloc(1024*1024,1).toString('base64')};
  assert.throws(() => sendCall(writer,{...base,params},false));
  sendCall(writer,{...base,params},true);
  assert.equal(calls.length,2);
  const {header,bytes} = calls[1];
  assert.equal(header.params_encoding,'json-utf8');
  assert.equal('params' in header,false);
  assert.equal(JSON.parse(bytes).image.length,params.image.length);
  const envelope = encodeMessage(header,bytes);
  assert.equal(envelope.readUInt32LE(4),bytes.length);
  assert.throws(() => sendCall(writer,{...base,params:'x'.repeat(MAX_CALL)},true));
});
