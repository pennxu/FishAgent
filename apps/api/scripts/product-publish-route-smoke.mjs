import assert from 'node:assert/strict';
import { createApp } from '../dist/app.js';

// 路由层冒烟：真实 HTTP -> 正式路由 -> 发布服务入参。
// 只把“真正调用闲鱼”的发布服务替换成记录器，不会在闲鱼上发布或修改任何商品。
const port = 18700 + (process.pid % 200);
const runtime = createApp({ host: '127.0.0.1', port, cookieSecure: false, allowInMemory: true, sessionIdleMs: 1_800_000, sessionAbsoluteMs: 28_800_000, xianyuQrMode: 'stub' });
await runtime.listen();

function cookiesFrom(response) { return (response.headers.getSetCookie?.() ?? []).map((value) => value.split(';', 1)[0]).join('; '); }
async function request(path, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, options);
  const body = await response.json();
  return { response, body };
}

try {
  const bootstrap = await request('/api/v1/auth/bootstrap', { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': 'publish-route-bootstrap' }, body: JSON.stringify({ email: 'publish-route@example.com', password: 'password-123', displayName: 'Publish Route' }) });
  assert.equal(bootstrap.response.status, 200);
  const cookie = cookiesFrom(bootstrap.response);
  const csrf = decodeURIComponent(cookie.match(/csrf_token=([^;]+)/)?.[1] ?? '');
  const adminId = bootstrap.body.data.profile.id;
  const account = await runtime.store.createAccount({ adminId, platform: 'xianyu', sellerRef: 'publish-route-seller' });
  const product = await runtime.store.createProduct({ adminId, accountId: account.id, externalProductRef: '1100000000001', title: '路由商品', description: '描述', priceMinor: 1, status: 'published' });

  const seen = [];
  runtime.productPublisher = {
    async publish(input) {
      seen.push(input);
      const current = await runtime.store.getProduct(adminId, product.id);
      return { product: current, mode: input.publishMode === 'create' ? 'created' : 'updated', itemId: current.externalProductRef, itemUrl: `https://www.goofish.com/item?id=${current.externalProductRef}`, category: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, postageMode: input.postageMode, imageUrls: [], replay: { source: 'smoke', steps: [] } };
    },
  };

  async function publish(extra) {
    const form = new FormData();
    form.set('accountId', account.id);
    form.set('productId', product.id);
    for (const [key, value] of Object.entries(extra)) form.set(key, value);
    form.set('title', '路由商品');
    form.set('description', '描述');
    form.set('priceMinor', '1');
    form.set('postageMode', 'free');
    form.append('images', new Blob([Buffer.from('smoke-image')], { type: 'image/jpeg' }), '0.jpg');
    return request('/api/v1/products/publish', { method: 'POST', headers: { cookie, 'X-CSRF-Token': csrf, 'Idempotency-Key': `publish-route-${seen.length}` }, body: form });
  }

  // 默认：已关联商品 -> auto（服务层据此更新原商品）。
  const auto = await publish({});
  assert.equal(auto.response.status, 201, JSON.stringify(auto.body));
  assert.equal(seen[0].productId, product.id);
  assert.equal(seen[0].publishMode, 'auto');
  assert.equal(seen[0].images.length, 1, 'the uploaded multipart image reaches the publish input');
  assert.equal(auto.body.data.mode, 'updated', 'the created/updated outcome is passed through to the page');

  // 显式 create：原商品已不存在时的“改为新建发布”。
  const created = await publish({ publishMode: 'create' });
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  assert.equal(seen[1].publishMode, 'create');
  assert.equal(created.body.data.mode, 'created');

  // 未知取值不会悄悄变成“新建”，回落到 auto。
  await publish({ publishMode: 'anything-else' });
  assert.equal(seen[2].publishMode, 'auto');

  console.info(JSON.stringify({ event: 'product_publish_route_smoke_passed', requests: seen.map((input) => ({ productId: input.productId, publishMode: input.publishMode })) }));
} finally {
  await runtime.close();
}
