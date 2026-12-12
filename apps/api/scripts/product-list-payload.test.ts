import assert from 'node:assert/strict';
import test from 'node:test';
import net from 'node:net';
import { createApp } from '../src/app.js';

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

// 商品集合响应（列表/同步）必须剥离发布图片的 base64 载荷：单件可达数百 KB，
// 逐件线性膨胀会让商品列表接口拖慢页面。编辑流程通过 GET /products/:id 取全量。
test('product list strips publish image payloads while detail keeps them', async () => {
  const runtime = createApp({ host: '127.0.0.1', port: await freePort(), cookieSecure: false, allowInMemory: true, sessionIdleMs: 1_800_000, sessionAbsoluteMs: 28_800_000, xianyuQrMode: 'stub', webSocketAllowedOrigins: ['http://localhost'] });
  try {
    await runtime.listen();
    const base = `http://127.0.0.1:${runtime.config.port}`;
    const bootstrap = await fetch(`${base}/api/v1/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json', 'Idempotency-Key': `plist-${process.pid}` }, body: JSON.stringify({ email: `plist-${process.pid}@example.com`, password: 'password-123', displayName: 'Payload' }) });
    assert.equal(bootstrap.ok, true, `bootstrap failed: ${bootstrap.status}`);
    const cookieParts = (bootstrap.headers.getSetCookie?.() ?? []).map((value) => value.split(';', 1)[0]);
    const cookie = cookieParts.join('; ');
    const csrfToken = decodeURIComponent((cookieParts.find((part) => part.startsWith('csrf_token=')) ?? '').slice('csrf_token='.length));
    const adminId = (await bootstrap.json()).data.profile.id;
    const account = await runtime.store.createAccount({ adminId, platform: 'xianyu', sellerRef: `plist-${process.pid}` });

    const create = await fetch(`${base}/api/v1/products`, { method: 'POST', headers: { 'content-type': 'application/json', cookie, 'X-CSRF-Token': csrfToken, 'Idempotency-Key': `plist-create-${process.pid}` }, body: JSON.stringify({ accountId: account.id, title: '载荷测试商品', priceMinor: 1990, attributesJson: { publish: { postageMode: 'free', images: [{ name: '0.jpg', mimeType: 'image/jpeg', size: 132374, dataUrl: 'data:image/jpeg;base64,AAAA' }] } } }) });
    assert.equal(create.ok, true, `create failed: ${create.status}`);
    const created = (await create.json()).data;
    assert.ok(created.id);

    const list = await fetch(`${base}/api/v1/products?accountId=${account.id}&page=1&pageSize=20`, { headers: { cookie } });
    assert.equal(list.ok, true);
    const listBody = await list.json();
    const listItem = listBody.data.items.find((item: { id: string }) => item.id === created.id);
    assert.ok(listItem, 'list should include the created product');
    const listPublish = (listItem.attributesJson as { publish?: { images?: Array<Record<string, unknown>> } }).publish;
    assert.equal(listPublish?.images?.[0]?.name, '0.jpg', 'list keeps image metadata');
    assert.equal(listPublish?.images?.[0]?.dataUrl, undefined, 'list must not carry base64 payloads');

    const detail = await fetch(`${base}/api/v1/products/${created.id}`, { headers: { cookie } });
    assert.equal(detail.ok, true);
    const detailBody = await detail.json();
    const detailPublish = (detailBody.data.attributesJson as { publish?: { images?: Array<Record<string, unknown>> } }).publish;
    assert.equal(detailPublish?.images?.[0]?.dataUrl, 'data:image/jpeg;base64,AAAA', 'detail keeps full payloads for edit restore');
  } finally {
    await runtime.close();
  }
});
