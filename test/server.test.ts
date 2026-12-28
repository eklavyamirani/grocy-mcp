// The real server process against a real, empty Grocy (GROCY_TEST_URL, see
// README), with a stand-in Pocket ID and the SDK's own MCP client.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';

const GROCY = process.env.GROCY_TEST_URL;
if (!GROCY) throw new Error('Set GROCY_TEST_URL to an empty Grocy (see README)');

const APP_URL = 'https://grocy.test';
const RESOURCE = `${APP_URL}/mcp`;
type Person = { email?: string; email_verified?: boolean; groups: string[] };
const PEOPLE: Record<string, Person> = {
  ana: { email: 'ana@example.test', email_verified: true, groups: ['platform-admins'] },
  ben: { email: 'ben@example.test', groups: ['platform-admins'] },
  cat: { email: 'cat@example.test', groups: ['platform-users'] },
  // As everyone who signed up is: Pocket ID marks no email verified on this platform.
  dan: { email: 'dan@example.test', email_verified: false, groups: ['platform-admins'] },
  eve: { groups: ['platform-admins'] },
  fay: { email: 'ana@example.test\r\nx-other: 1', groups: ['platform-admins'] },
};

let base = '';
let issuer = '';
let idp: Server;
let idpDown = false;
let key: CryptoKey;
let server: ChildProcess;

function token(sub: string, claims: { aud?: string; iss?: string; exp?: string; signer?: CryptoKey } = {}): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(claims.iss ?? issuer)
    .setSubject(sub)
    .setAudience(claims.aud ?? RESOURCE)
    .setIssuedAt()
    .setExpirationTime(claims.exp ?? '5m')
    .sign(claims.signer ?? key);
}

const post = (authorization?: string, extra: Record<string, string> = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(authorization && { authorization }), ...extra },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

/** Grocy's own API, as the page would use it. */
async function grocy(path: string, email = 'ana@example.test') {
  const response = await fetch(`${GROCY}/api${path}`, { headers: { 'x-auth-request-email': email } });
  return response.json() as Promise<any>;
}

async function connect(sub: string) {
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${await token(sub)}` } } }));
  const raw = async (name: string, args: Record<string, unknown> = {}) => (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
  return {
    client,
    /** The tool's answer; fails the test if it is an error. */
    ok: async (name: string, args?: Record<string, unknown>) => {
      const result = await raw(name, args);
      assert.ok(!result.isError, `${name}: ${result.content[0].text}`);
      return JSON.parse(result.content[0].text);
    },
    /** The tool's error message; fails the test if it worked. */
    fails: async (name: string, args?: Record<string, unknown>) => {
      const result = await raw(name, args);
      assert.ok(result.isError, `${name} should fail, said ${result.content[0].text}`);
      return result.content[0].text;
    },
  };
}

const names = (rows: { name?: string; product?: string }[]) => rows.map((r) => r.name ?? r.product);
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  assert.deepEqual(await grocy('/objects/products'), [], 'the test Grocy must be empty');
  const pair = await generateKeyPair('RS256');
  key = pair.privateKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
  idp = createServer((req, res) => {
    const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (idpDown) return res.writeHead(502).end();
    if (req.url === '/.well-known/openid-configuration') return json({ issuer, jwks_uri: `${issuer}/jwks`, userinfo_endpoint: `${issuer}/userinfo` });
    if (req.url === '/jwks') return json({ keys: [jwk] });
    const { sub } = JSON.parse(Buffer.from(req.headers.authorization!.split('.')[1], 'base64url').toString());
    return json({ sub, ...PEOPLE[sub] });
  });
  await once(idp.listen(0, '127.0.0.1'), 'listening');
  issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;

  const port = 20_000 + Math.floor(Math.random() * 10_000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['src/index.ts'], {
    cwd: new URL('..', import.meta.url),
    env: { PATH: process.env.PATH, PORT: String(port), GROCY_URL: GROCY, APP_URL, OIDC_ISSUER: issuer, MCP_ALLOWED_GROUPS: 'platform-admins' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    server.on('exit', (code) => reject(new Error(`the server exited (${code})`)));
    server.stdout!.on('data', (chunk) => String(chunk).includes('listening') && resolve());
  });
});

after(() => {
  server?.kill('SIGTERM');
  idp?.close();
});

describe('who gets in', () => {
  it('answers a missing token with the way to sign in', async () => {
    const response = await post();
    assert.equal(response.status, 401);
    assert.equal(response.headers.get('www-authenticate'), `Bearer resource_metadata="${APP_URL}/.well-known/oauth-protected-resource/mcp"`);
    const metadata = (await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json()) as any;
    assert.equal(metadata.resource, RESOURCE);
    assert.deepEqual(metadata.authorization_servers, [issuer]);
  });

  it('refuses tokens that are not for it, forged, expired, or from outside the group', async () => {
    const other = (await generateKeyPair('RS256')).privateKey;
    const bad = {
      'another app': await token('ana', { aud: 'https://canvas.test/mcp' }),
      'another issuer': await token('ana', { iss: 'https://evil.test' }),
      'another key': await token('ana', { signer: other }),
      expired: await token('ana', { exp: '-1m' }),
      'not in the group': await token('cat'),
      'no email': await token('eve'),
      'an email with a line break': await token('fay'),
    };
    for (const [what, value] of Object.entries(bad)) assert.equal((await post(`Bearer ${value}`)).status, 401, what);
    assert.equal((await post(`Bearer ${await token('ana')}`)).status, 200);
    assert.equal((await post(`Bearer ${await token('dan')}`)).status, 200, 'an email Pocket ID has not verified');
  });

  it('ignores identity headers from outside', async () => {
    assert.equal((await post(undefined, { 'x-auth-request-email': 'ana@example.test' })).status, 401);
    const { client } = await connect('ben');
    await client.close();
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${await token('ben')}`, 'x-auth-request-email': 'ana@example.test' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'add_to_shopping_list', arguments: { items: [{ name: 'Who am I' }] } } }),
    });
    assert.equal(response.status, 200);
    assert.ok((await grocy('/users')).some((u: any) => u.username === 'ben@example.test'), 'Grocy saw ben, from the token');
  });

  it('says 503, not 401, when Pocket ID is down', async () => {
    const fresh = await token('ana', { exp: '4m' });
    idpDown = true;
    try {
      assert.equal((await post(`Bearer ${fresh}`)).status, 503);
    } finally {
      idpDown = false;
    }
  });

  it('serves nothing else', async () => {
    for (const path of ['/', '/api/stock', '/mcp/x', '/mcpx']) assert.equal((await fetch(base + path)).status, 404, path);
    assert.equal((await fetch(`${base}/health`)).status, 200);
  });
});

describe('a household', () => {
  let ana: Awaited<ReturnType<typeof connect>>;
  before(async () => {
    ana = await connect('ana');
    for (const [kind, name] of [['store', 'Costco'], ['store', "Trader Joe's"], ['location', 'Pantry'], ['shopping_list', 'Wishlist']]) await ana.ok('add_name', { kind, name });
    await ana.ok('add_name', { kind: 'unit', name: 'Gram', plural: 'Grams' });
  });
  after(() => ana.client.close());

  it('lists the names in use, and refuses a name twice', async () => {
    const o = await ana.ok('get_overview');
    assert.deepEqual(o.stores, ['Costco', "Trader Joe's"]);
    assert.deepEqual(names(o.shoppingLists), ['Shopping list', 'Wishlist']);
    assert.ok(o.units.includes('Gram') && o.locations.includes('Pantry'));
    assert.match(await ana.fails('add_name', { kind: 'store', name: 'costco' }), /already a store "Costco"/);
  });

  it('creates products, all or none', async () => {
    await ana.ok('create_products', { products: [
      { name: 'Milk', unit: 'Piece', location: 'Fridge', store: 'Costco', dueDays: 10 },
      { name: 'Rice', unit: 'Gram', location: 'Pantry', store: "Trader Joe's", minStock: 500 },
      { name: "M&M's", unit: 'Pack', location: 'pantry', barcode: '4011100091108' },
    ] });
    assert.match(await ana.fails('create_products', { products: [{ name: 'Salt', unit: 'Piece', location: 'Pantry' }, { name: 'milk', unit: 'Piece', location: 'Fridge' }] }), /already a product "Milk"/);
    assert.match(await ana.fails('create_products', { products: [{ name: 'Salt', unit: 'Piece', location: 'Cellar' }] }), /No location "Cellar"/);
    assert.match(await ana.fails('create_products', { products: [{ name: 'Sweets', unit: 'Piece', location: 'Pantry', barcode: '4011100091108' }] }), /belongs to "M&M's"/);
    assert.deepEqual(names((await ana.ok('find_products', { query: '' })).products), ["M&M's", 'Milk', 'Rice']);
    assert.deepEqual(names((await ana.ok('find_products', { barcode: '4011100091108' })).products), ["M&M's"]);
    assert.match((await ana.ok('find_products', { barcode: '2000000000008' })).note, /printed by the store/);
  });

  it('changes products', async () => {
    const { updated } = await ana.ok('update_products', { products: [{ product: "m&m's", store: 'Costco', addBarcode: '036000291452' }] });
    assert.equal(updated[0].store, 'Costco');
    assert.equal(updated[0].unit, 'Pack', 'the rest stays');
    assert.deepEqual(names((await ana.ok('find_products', { barcode: '0036000291452' })).products), ["M&M's"], 'UPC-A read as EAN-13');
    assert.equal((await ana.ok('update_products', { products: [{ product: "M&M's", store: null }] })).updated[0].store, undefined);
  });

  it('keeps a shopping list by store, with free text for the rest', async () => {
    const { added } = await ana.ok('add_to_shopping_list', { items: [{ name: 'milk', amount: 2, note: 'Whole, not skim' }, { name: 'Rice', amount: 1000 }, { name: 'Basil', note: 'the big bunch' }, { name: 'Flour', amount: 500, unit: 'g' }] });
    assert.deepEqual(names(added), ['Milk', 'Rice', 'Basil (the big bunch)', 'Flour (500 g)']);
    assert.equal(added[0].note, 'Whole, not skim');
    const costco = await ana.ok('get_shopping_list', { store: 'costco' });
    assert.deepEqual(names(costco.items), ['Milk']);
    assert.deepEqual(names(costco.anyStore), ['Who am I', 'Basil (the big bunch)', 'Flour (500 g)']);
    assert.equal(costco.otherStores, 1);
    const again = await ana.ok('add_to_shopping_list', { items: [{ name: 'Milk', amount: 9 }, { name: 'basil' }] });
    assert.deepEqual([again.added, names(again.alreadyThere), again.alreadyThere[0].amount], [[], ['Milk', 'Basil (the big bunch)'], 2]);
    assert.match(await ana.fails('add_to_shopping_list', { list: 'Garden', items: [{ name: 'Hose' }] }), /No shopping list "Garden".*"Wishlist"/);
    await ana.ok('add_to_shopping_list', { list: 'wishlist', items: [{ name: 'Headphones', note: 'https://example.com/h' }] });
    assert.deepEqual(names((await ana.ok('get_shopping_list', { list: 'Wishlist' })).items), ['Headphones (https://example.com/h)']);
  });

  it('changes and removes items', async () => {
    const { items } = await ana.ok('get_shopping_list');
    const id = (name: string) => items.find((i: any) => i.name.startsWith(name)).id;
    const { updated } = await ana.ok('update_shopping_list', { items: [{ id: id('Milk'), amount: 3 }, { id: id('Flour'), done: true }] });
    assert.deepEqual([updated[0].amount, updated[0].note, updated[1].done], [3, 'Whole, not skim', true]);
    assert.ok(!names((await ana.ok('get_shopping_list')).items).includes('Flour (500 g)'));
    assert.deepEqual((await ana.ok('remove_from_shopping_list', { ids: [id('Who am I'), id('Flour')] })).removed, ['Who am I', 'Flour (500 g)']);
    assert.match(await ana.fails('remove_from_shopping_list', { ids: [id('Milk'), 99999] }), /99999.*Nothing was changed/);
    assert.ok(names((await ana.ok('get_shopping_list')).items).includes('Milk'));
  });

  it('never stores anything Grocy would show as HTML', async () => {
    const attacks = ['<img src=x onerror=alert(1)>', '&lt;img src=x onerror=alert(2)&gt;', '&amp;lt;img src=x onerror=alert(3)&amp;gt;', '&ltimg src=x onerror=alert(4)&gt', '&#60;img src=x onerror=alert(5)&#62;', '&#x3c;img src=x onerror=alert(6)>'];
    const { added } = await ana.ok('add_to_shopping_list', { list: 'Wishlist', items: attacks.map((name) => ({ name })) });
    assert.equal(added.length, attacks.length);
    await ana.ok('save_recipe', { name: 'Trap', instructions: attacks.join('\n') });
    for (const row of await grocy('/objects/shopping_list')) assert.doesNotMatch(row.note ?? '', /</);
    const trap = (await grocy('/objects/recipes')).find((r: any) => r.name === 'Trap');
    assert.doesNotMatch(trap.description.replaceAll(/<\/?p>|<br ?\/?>/g, ''), /</);
    const page = await (await fetch(`${GROCY}/shoppinglist?list=2`, { headers: { 'x-auth-request-email': 'ana@example.test' } })).text();
    assert.ok(page.includes('onerror=alert(2)'), 'the text is on the page');
    assert.doesNotMatch(page, /<img[^>]*onerror/);
    await ana.ok('remove_from_shopping_list', { ids: added.map((i: any) => i.id) });
  });

  it('records purchases: when, how much, where, at what price, and off the list', async () => {
    const { items } = await ana.ok('get_shopping_list');
    const basil = items.find((i: any) => i.name.startsWith('Basil')).id;
    assert.match(await ana.fails('buy_products', { purchases: [{ product: 'Milk' }, { itemId: basil }] }), /free text.*create_products/);
    assert.equal((await ana.ok('get_history')).totals.purchases, 0, 'none, not the first of two');
    await ana.ok('create_products', { products: [{ name: 'Basil', unit: 'Piece', location: 'Fridge' }] });
    const { bought } = await ana.ok('buy_products', { purchases: [
      { product: 'milk', totalPrice: 4.2, date: daysAgo(3) },
      { itemId: basil, product: 'Basil', totalPrice: 2, store: "Trader Joe's", due: daysAgo(-2) },
    ] });
    assert.deepEqual({ ...bought[0], transactionId: null }, { product: 'Milk', amount: 3, unit: 'Pieces', totalPrice: 4.2, store: 'Costco', date: daysAgo(3), due: daysAgo(-7), takenOffList: true, transactionId: null });
    assert.deepEqual([bought[1].store, bought[1].due, bought[1].takenOffList], ["Trader Joe's", daysAgo(-2), true]);
    assert.deepEqual(names((await ana.ok('get_shopping_list')).items), ['Rice']);
    assert.match(await ana.fails('buy_products', { purchases: [{ product: 'Mlik' }] }), /No product "Mlik"/);
  });

  it('records what is used and wasted, and what the waste cost', async () => {
    const { used } = await ana.ok('use_products', { products: [{ product: 'Milk', amount: 1 }, { product: 'Milk', amount: 0.5, wasted: true }, { product: 'Basil', amount: 'all', wasted: true }] });
    assert.deepEqual(used.map((u: any) => [u.product, u.amount, u.wasted ?? false, u.cost, u.leftInStock]), [['Milk', 1, false, 1.4, 1.5], ['Milk', 0.5, true, 0.7, 1.5], ['Basil', 1, true, 2, 0]]);
    assert.match(await ana.fails('use_products', { products: [{ product: 'Milk', amount: 1 }, { product: 'Milk', amount: 1 }] }), /has 0.5 .*Nothing was recorded/);
    const h = await ana.ok('get_history', { days: 30 });
    assert.deepEqual(h.totals, { purchases: 2, spent: 6.2, withoutPrice: 0, wasted: 2, wastedCost: 2.7 });
    const waste = await ana.ok('get_history', { wasted: true, store: 'Costco' });
    assert.deepEqual(waste.entries.map((e: any) => [e.what, e.product, e.amount, e.cost, e.date]), [['wasted', 'Milk', 0.5, 0.7, today()]]);
    assert.equal((await ana.ok('get_history', { days: 1, product: 'milk' })).totals.purchases, 0, 'bought three days ago');
  });

  it('undoes a purchase once', async () => {
    const { bought } = await ana.ok('buy_products', { purchases: [{ product: 'Milk', amount: 5 }] });
    await ana.ok('undo', { transactionId: bought[0].transactionId });
    assert.match(await ana.fails('undo', { transactionId: bought[0].transactionId }), /already undone/);
    assert.equal((await ana.ok('get_stock', { query: 'milk' })).inStock[0].amount, 1.5);
    assert.ok(await ana.fails('undo', {}));
  });

  it('shows stock, what is due and what is short', async () => {
    const s = await ana.ok('get_stock');
    assert.deepEqual(s.inStock.map((i: any) => [i.product, i.amount, i.location, i.due]), [['Milk', 1.5, 'Fridge', daysAgo(-7)]]);
    assert.deepEqual(s.belowMinimum, [{ product: 'Rice', missing: 500 }]);
    assert.deepEqual((await ana.ok('get_stock', { dueWithinDays: 2 })).inStock, []);
    assert.equal((await ana.ok('get_stock', { dueWithinDays: 8 })).inStock[0].status, 'due soon');
  });

  it('saves, shops for and cooks a recipe', async () => {
    assert.match(await ana.fails('save_recipe', { name: 'Rice pudding', ingredients: [{ product: 'Milk', amount: 1 }, { product: 'Sugar', amount: 1 }] }), /Nothing was saved. No product "Sugar"/);
    const saved = await ana.ok('save_recipe', { name: 'Rice pudding', servings: 2, instructions: 'Boil the milk.\n\nAdd rice & stir.', ingredients: [{ product: 'Milk', amount: 1 }, { product: 'Rice', amount: 200, note: 'short grain' }] });
    assert.equal(saved.instructions, 'Boil the milk.\n\nAdd rice & stir.');
    assert.deepEqual(saved.ingredients.map((i: any) => [i.product, i.amount, i.unit, i.missing ?? 0]), [['Milk', 1, 'Piece', 0], ['Rice', 200, 'Grams', 200]]);
    assert.match(await ana.fails('save_recipe', { name: 'rice pudding' }), /already a recipe/);
    const { items } = await ana.ok('get_shopping_list');
    await ana.ok('remove_from_shopping_list', { ids: items.map((i: any) => i.id) });
    const { putOnList } = await ana.ok('shop_for_recipe', { recipe: 'Rice pudding' });
    assert.deepEqual(putOnList.map((i: any) => [i.name, i.amount]), [['Rice', 200]]);
    await ana.ok('buy_products', { purchases: [{ product: 'Rice', amount: 1000, totalPrice: 3 }] });
    const pudding = (await ana.ok('get_recipes')).recipes.find((r: any) => r.name === 'Rice pudding');
    assert.equal(pudding.canCookNow, true);
    const cooked = await ana.ok('cook_recipe', { recipe: 'rice pudding' });
    assert.deepEqual(cooked.takenFromStock.map((i: any) => [i.product, i.amount]), [['Milk', 1], ['Rice', 200]]);
    assert.deepEqual((await ana.ok('get_stock')).inStock.map((i: any) => [i.product, i.amount]), [['Milk', 0.5], ['Rice', 800]]);
    const changed = await ana.ok('save_recipe', { recipe: 'Rice pudding', ingredients: [{ product: 'Rice', amount: 250 }] });
    assert.deepEqual([names(changed.ingredients), changed.servings, changed.instructions.startsWith('Boil')], [['Rice'], 2, true]);
  });

  it('keeps chores', async () => {
    const { chores } = await ana.ok('create_chore', { name: 'Descale kettle', period: 'daily', every: 30, start: daysAgo(2) });
    assert.deepEqual([chores[0].name, chores[0].overdue], ['Descale kettle', true]);
    const { tracked } = await ana.ok('track_chores', { chores: [{ chore: 'descale kettle' }] });
    assert.equal((await ana.ok('get_chores')).chores[0].overdue, undefined);
    await ana.ok('undo', { choreExecutionId: tracked[0].choreExecutionId });
    assert.equal((await ana.ok('get_chores')).chores[0].overdue, true);
    assert.match(await ana.fails('create_chore', { name: 'Bins', period: 'weekly' }), /needs weekdays/);
    assert.match(await ana.fails('track_chores', { chores: [{ chore: 'Bins' }] }), /No chore "Bins"/);
  });

  it('refuses arguments it does not know', async () => {
    assert.ok(await ana.fails('buy_products', { purchases: [{ product: 'Milk', price: 3 }] }));
    assert.ok(await ana.fails('buy_products', { purchases: [{ product: 'Milk', date: '2026-02-30' }] }));
    assert.ok(await ana.fails('undo', { transactionId: '../../objects/products/1' }));
  });

  it('shares one household between people', async () => {
    const ben = await connect('ben');
    assert.deepEqual(names((await ben.ok('get_stock')).inStock), ['Milk', 'Rice']);
    await ben.client.close();
  });
});
