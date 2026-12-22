// Product picture uploads: every way they used to fail, and the whole path from
// choosing a file to seeing it on the website.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const sharp = require('sharp');
const { startApp } = require('./helpers/harness');

const AS = { as: 'admin' };
let app;
// The public allowance is as small as in production, so the limits are really exercised
before(async () => { app = await startApp({ env: { RATE_LIMIT_MAX_REQUESTS: '30', ADMIN_RATE_LIMIT_MAX_REQUESTS: '600' } }); });
after(() => app.close());

const picture = (format, width = 900, height = 600) => sharp({ create: { width, height, channels: 3, background: '#0a7766' } })[format]().toBuffer();
async function upload(buffer, type, name, { cookie = 'sb_token=admin' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type }), name);
  const res = await fetch(`${app.base}/api/admin/media/upload`, { method: 'POST', headers: cookie ? { cookie } : {}, body: form });
  return { status: res.status, json: await res.json(), cookies: res.headers.getSetCookie() };
}

test('JPG, JPEG, PNG and WebP all upload', async () => {
  for (const [format, type, name] of [['jpeg', 'image/jpeg', 'a.jpg'], ['jpeg', 'image/jpeg', 'a.jpeg'], ['png', 'image/png', 'a.png'], ['webp', 'image/webp', 'a.webp']]) {
    const { status, json } = await upload(await picture(format), type, name);
    assert.equal(status, 201, `${name}: ${json.message}`);
  }
});

test('a good picture is accepted whatever its name or stated type says', async () => {
  const jpeg = await picture('jpeg');
  assert.equal((await upload(jpeg, 'image/jpg', 'phone.jpg')).status, 201, 'old type name');
  assert.equal((await upload(jpeg, '', 'phone.jpg')).status, 201, 'no type');
  assert.equal((await upload(await picture('webp'), 'image/jpeg', 'from-a-shop.jpg')).status, 201, 'WebP saved as .jpg');
});

test('bad files are refused with a reason, and nothing is stored', async () => {
  const before = app.db.objects.size;
  const jpeg = await picture('jpeg');
  const cases = [
    [Buffer.from('<script>alert(1)</script>'), 'image/jpeg', 'x.jpg', /isn't an allowed file/],
    [Buffer.from('MZ program'), 'application/octet-stream', 'x.exe', /isn't an allowed file/],
    [jpeg.subarray(0, 300), 'image/jpeg', 'cut.jpg', /damaged or incomplete/],
    [Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(50)]), 'image/heic', 'iphone.heic', /HEIC/],
    [Buffer.concat([jpeg, Buffer.alloc(21 * 1024 * 1024)]), 'image/jpeg', 'huge.jpg', /too large.*20 MB/]
  ];
  for (const [buffer, type, name, reason] of cases) {
    const { status, json } = await upload(buffer, type, name);
    assert.equal(status, 400, name);
    assert.match(json.message, reason, name);
  }
  assert.equal(app.db.objects.size, before);
});

test('only people with a dashboard role can upload', async () => {
  const png = await picture('png');
  assert.equal((await upload(png, 'image/png', 'a.png', { cookie: '' })).status, 401);
  assert.equal((await upload(png, 'image/png', 'a.png', { cookie: 'sb_token=visitor' })).status, 403);
});

test('a storage failure is explained, and half-saved copies are cleaned up', async () => {
  const files = app.db.objects.size;
  const rows = app.db.table('media').length;
  app.db.failures.upload = (path) => (path.endsWith('.jpg') ? 'storage is down' : null); // the third copy
  const { status, json } = await upload(await picture('png'), 'image/png', 'a.png');
  app.db.failures.upload = null;
  assert.equal(status, 502);
  assert.match(json.message, /try again/);
  assert.ok(!json.message.includes('storage is down'), 'internal details stay on the server');
  assert.equal(app.db.objects.size, files);
  assert.equal(app.db.table('media').length, rows);
});

test('a long editing session does not use up the allowance for uploads', async () => {
  const { json: { id } } = await app.post('/api/admin/products', {}, AS);
  for (let i = 0; i < 250; i++) assert.equal((await app.put(`/api/admin/products/${id}/draft`, { name: `Autosave ${i}` }, AS)).status, 200, `autosave ${i}`);
  assert.equal((await upload(await picture('png'), 'image/png', 'a.png')).status, 201);
});

test('an expired session is renewed once for all requests that need it', async () => {
  app.db.users.renewed = app.db.users.admin;
  app.db.refreshTokens.set('refresh-1', { access_token: 'renewed', refresh_token: 'refresh-2', expires_in: 3600 });
  const png = await picture('png');
  const results = await Promise.all([1, 2, 3].map(() => upload(png, 'image/png', 'a.png', { cookie: 'sb_token=expired; sb_refresh=refresh-1' })));
  for (const { status, cookies } of results) {
    assert.equal(status, 201);
    assert.ok(cookies.some((c) => c.startsWith('sb_token=renewed') && /HttpOnly/.test(c) && /SameSite=Strict/.test(c)));
    assert.ok(cookies.some((c) => c.startsWith('sb_refresh=refresh-2') && /HttpOnly/.test(c)));
  }
  assert.equal((await upload(png, 'image/png', 'a.png', { cookie: 'sb_token=expired; sb_refresh=made-up' })).status, 401);
});

test('renewal never gives access to an account without a role', async () => {
  app.db.users.renewedVisitor = app.db.users.visitor;
  app.db.refreshTokens.set('refresh-v', { access_token: 'renewedVisitor', refresh_token: 'refresh-v2', expires_in: 3600 });
  assert.equal((await upload(await picture('png'), 'image/png', 'a.png', { cookie: 'sb_refresh=refresh-v' })).status, 403);
});

test('add, publish, replace and remove: visitors see exactly the published pictures', async () => {
  const store = async (format) => (await upload(await picture(format), `image/${format}`, `p.${format}`)).json.item;
  const [a, b, c] = [await store('jpeg'), await store('png'), await store('webp')];
  const { json: { id } } = await app.post('/api/admin/products', {}, AS);
  const save = (fields) => app.put(`/api/admin/products/${id}/draft`, fields, AS);
  const publish = async () => assert.equal((await app.post(`/api/admin/products/${id}/publish`, {}, AS)).status, 200);
  const live = async () => (await app.get(`/api/products/${id}`)).json.product.images;

  assert.equal((await save({ name: 'Uploaded lamp', price: 100, affiliate_link: 'https://shop.test/x', description: '<p>Lamp</p>', images: [a.url, b.url] })).status, 200);
  assert.deepEqual((await app.get(`/api/admin/products/${id}`, AS)).json.product.images, [a.url, b.url], 'still there after a refresh');
  await publish();
  assert.deepEqual(await live(), [a.url, b.url]);
  const listed = (await app.get('/api/products?perPage=100')).json.items.find((p) => p.id === id);
  assert.equal(listed.images[0], a.url);
  assert.ok((await app.get('/api/home')).text.includes(a.url), 'homepage');

  await save({ images: [c.url, b.url] });
  assert.deepEqual(await live(), [a.url, b.url], 'nothing changes until it is published');
  await publish();
  assert.deepEqual(await live(), [c.url, b.url]);
  await save({ images: [c.url] });
  await publish();
  assert.deepEqual(await live(), [c.url]);
});

test('a product only accepts pictures from the library, and a deleted one does not block saving', async () => {
  const { json: { id } } = await app.post('/api/admin/products', {}, AS);
  const save = (images) => app.put(`/api/admin/products/${id}/draft`, { images }, AS);
  for (const url of ['https://evil.test/x.png', 'javascript:alert(1)', '/etc/passwd']) assert.equal((await save([url])).status, 400, url);
  const pdf = (await upload(Buffer.from('%PDF-1.4 test'), 'application/pdf', 'a.pdf')).json.item;
  assert.equal((await save([pdf.url])).status, 400, 'a PDF is not a picture');

  const { item } = (await upload(await picture('png'), 'image/png', 'a.png')).json;
  assert.equal((await save([item.url])).status, 200);
  assert.equal((await app.del(`/api/admin/media/${item.id}?force=true`, AS)).status, 200);
  assert.equal((await save([item.url])).status, 200);
});
