import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryStore } from '../src/store-memory.js';
import { ProductAutomationService, defaultProductAutomationConfig } from '../src/product-automation.js';
import { ProductService, ServiceError } from '../src/services.js';
import type { ProductAutomationConfig } from '../src/domain.js';

async function setup() {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: 'delete@example.com', passwordHash: 'hash', displayName: 'Delete' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `delete-${Math.random()}` });
  const product = await store.createProduct({ adminId: admin.id, accountId: account.id, title: '待删除商品', status: 'draft' });
  const coupon = await store.createCouponBatch({ adminId: admin.id, accountId: account.id, label: '发货卡券', purpose: 'text' });
  await store.importCouponItems({ adminId: admin.id, batchId: coupon.id, contents: ['coupon-1'] });
  const automation = new ProductAutomationService(store, async () => 'audit-id');
  const products = new ProductService(store, async () => 'audit-id');
  return { store, admin, account, product, coupon, automation, products };
}

test('product delete removes the product with automation config and coupon bindings', async () => {
  const { admin, product, coupon, store, automation, products } = await setup();
  const config = { ...defaultProductAutomationConfig(), paidAutoDelivery: { ...defaultProductAutomationConfig().paidAutoDelivery, enabled: true, couponBatchIds: [coupon.id], autoConfirm: true } } satisfies ProductAutomationConfig;
  await automation.update({ adminId: admin.id, productId: product.id, expectedConfigVersion: 1, config, requestId: 'req-1', traceId: 'trace-1' });
  assert.ok(await store.getProductAutomation(admin.id, product.id));
  const batchVersionBeforeDelete = (await store.getCouponBatch(admin.id, coupon.id))?.version ?? 0;

  const result = await products.delete({ adminId: admin.id, productId: product.id, requestId: 'req-2', traceId: 'trace-2' });
  assert.equal(result.id, product.id);
  assert.equal(await store.getProduct(admin.id, product.id), undefined);
  assert.equal(await store.getProductAutomation(admin.id, product.id), undefined);
  assert.equal((await store.listProducts(admin.id, { accountId: product.accountId })).total, 0);
  assert.equal((await store.getCouponBatch(admin.id, coupon.id))?.version, batchVersionBeforeDelete + 1);
});

test('product delete returns 404 for unknown ids and cross-admin products', async () => {
  const { admin, product, store, products } = await setup();
  const other = await store.createAdmin({ email: 'other-delete@example.com', passwordHash: 'hash', displayName: 'Other' });
  await assert.rejects(
    () => products.delete({ adminId: admin.id, productId: 'not-a-uuid', requestId: 'req-3', traceId: 'trace-3' }),
    (error: unknown) => error instanceof ServiceError && error.statusCode === 404,
  );
  await assert.rejects(
    () => products.delete({ adminId: admin.id, productId: '00000000-0000-0000-0000-000000000001', requestId: 'req-4', traceId: 'trace-4' }),
    (error: unknown) => error instanceof ServiceError && error.statusCode === 404,
  );
  await assert.rejects(
    () => products.delete({ adminId: other.id, productId: product.id, requestId: 'req-5', traceId: 'trace-5' }),
    (error: unknown) => error instanceof ServiceError && error.statusCode === 404,
  );
  assert.ok(await store.getProduct(admin.id, product.id));
});
