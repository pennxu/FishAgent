import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryStore } from '../src/store-memory.js';
import { ProductPublishService, PRODUCT_PUBLISH_API, PRODUCT_PROPERTY_RECOMMEND_API } from '../src/product-publish.js';
import { ProductService, ServiceError } from '../src/services.js';
import { XianyuMtopClient } from '../src/xianyu-mtop.js';

// 从草稿发布必须复用原商品行（回填闲鱼编号、置为 published、保留知识库），
// 不再产生"草稿 + 发布副本"双行重复。
test('publish with productId reuses the draft row and keeps its knowledge base', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: `reuse-${process.pid}@example.com`, passwordHash: 'hash', displayName: 'Reuse' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `reuse-${process.pid}` });
  const draft = await store.createProduct({ adminId: admin.id, accountId: account.id, title: '旧标题', description: '旧描述', knowledgeBase: '发货话术知识库，必须保留。', priceMinor: 1000, status: 'draft' });

  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string, _version: string) => {
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return { success: true, response: { data: { catId: '50025980', catName: '教辅书籍', channelCatId: 'ch-1', tbCatId: 'tb-1', propList: [] } } };
      if (api === PRODUCT_PUBLISH_API) return { success: true, response: { data: { itemId: 'PUB-ITEM-1' } } };
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const products = new ProductService(store, audit);
  const publisher = new ProductPublishService(xianyuStub as never, products, async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id,
    accountId: account.id,
    productId: draft.id,
    title: '精简后的新标题',
    description: 'AI 优化后的描述。',
    categoryCode: '50025980',
    priceMinor: 1990,
    postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-reuse-1',
    traceId: 'trace-reuse-1',
  });

  assert.equal(result.itemId, 'PUB-ITEM-1');
  assert.equal(result.product.id, draft.id, 'publish must reuse the draft row, not create a new one');
  assert.equal(result.product.externalProductRef, 'PUB-ITEM-1');
  assert.equal(result.product.status, 'published');
  assert.equal(result.product.title, '精简后的新标题');
  assert.equal(result.product.knowledgeBase, '发货话术知识库，必须保留。', 'knowledge base must survive publish reuse');
  assert.equal((await store.listProducts(admin.id, { accountId: account.id })).total, 1, 'no duplicate row may be created');
});

test('publish without productId keeps the create-new behavior', async () => {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: `create-${process.pid}@example.com`, passwordHash: 'hash', displayName: 'Create' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `create-${process.pid}` });
  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string) => {
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return { success: true, response: { data: { catId: 'c1', catName: '分类', channelCatId: 'ch' } } };
      if (api === PRODUCT_PUBLISH_API) return { success: true, response: { data: { itemId: 'PUB-ITEM-2' } } };
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id,
    accountId: account.id,
    title: '全新发布',
    description: '描述',
    priceMinor: 500,
    postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-reuse-2',
    traceId: 'trace-reuse-2',
  });

  assert.notEqual(result.product.id, undefined);
  assert.equal(result.product.externalProductRef, 'PUB-ITEM-2');
  assert.equal((await store.listProducts(admin.id, { accountId: account.id })).total, 1);
});

type Call = { api: string; data: Record<string, unknown>; options: unknown };
const ok = (response: Record<string, unknown>) => ({ success: true, accountInvalid: false, cookieHeader: 'redacted', response });
const businessFailure = (message: string) => ({ success: false, accountInvalid: false, errorCode: 'MTOP_BUSINESS_ERROR', message, cookieHeader: 'redacted' });

async function linkedProductStore(prefix: string) {
  const store = new MemoryStore();
  const admin = await store.createAdmin({ email: `${prefix}-${process.pid}@example.com`, passwordHash: 'hash', displayName: 'Relist' });
  const account = await store.createAccount({ adminId: admin.id, platform: 'xianyu', sellerRef: `${prefix}-${process.pid}` });
  const product = await store.createProduct({ adminId: admin.id, accountId: account.id, externalProductRef: 'ITEM-OLD-1', title: '旧标题', description: '旧描述', knowledgeBase: '发货话术知识库。', priceMinor: 100, status: 'published' });
  return { store, admin, account, product };
}

// 商品已关联闲鱼商品时再次发布，必须更新原商品（商品 ID 不变），
// 不能在闲鱼上再发布出一个新商品。
test('republishing a linked product updates the existing xianyu item instead of creating a new one', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-edit');
  const calls: Call[] = [];
  let uploads = 0;
  const xianyuStub = {
    uploadChatImage: async () => { uploads += 1; return { success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }; },
    callApi: async (_adminId: string, _accountId: string, api: string, _version: string, data: Record<string, unknown>, _extra: unknown, options: unknown) => {
      calls.push({ api, data, options });
      if (api === 'mtop.idle.pc.idleitem.editDetail') return ok({ data: { itemId: 'ITEM-OLD-1', quantity: '0', title: '旧标题', itemAddrDTO: { area: '浦口区', city: '南京', divisionId: '320111', gps: '32.059796,118.627165', prov: '江苏', addressType: 5 } } });
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return ok({ data: { categoryPredictResult: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, cardList: [] } });
      if (api === 'mtop.idle.pc.idleitem.edit') return ok({ data: { itemId: 'ITEM-OLD-1' } });
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id,
    title: '重新上架后的新标题', description: '描述有更新。', priceMinor: 100, postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-1', traceId: 'trace-relist-1',
  });

  assert.deepEqual(calls.map((call) => call.api), ['mtop.idle.pc.idleitem.editDetail', PRODUCT_PROPERTY_RECOMMEND_API, 'mtop.idle.pc.idleitem.edit']);
  assert.equal(calls[0]!.data.itemId, 'ITEM-OLD-1', 'the linked item is checked before any image upload');
  assert.deepEqual((calls[0]!.options as { expectedBusinessErrors?: string[] }).expectedBusinessErrors, ['FAIL_BIZ_ITEM_NOT_FOUND'], 'a missing item is not an account health failure');
  assert.equal(calls[2]!.data.itemId, 'ITEM-OLD-1');
  assert.equal(calls[2]!.data.quantity, '1', 'the official edit request carries quantity "1"');
  assert.equal((calls[2]!.data.itemTextDTO as { title: string }).title, '重新上架后的新标题');
  assert.deepEqual((calls[2]!.options as { expectedBusinessErrors?: string[] }).expectedBusinessErrors, ['FAIL_BIZ'], 'an item-level rejection is not an account health failure');
  assert.deepEqual(calls[2]!.data.itemAddrDTO, { area: '浦口区', city: '南京', divisionId: '320111', gps: '32.059796,118.627165', prov: '江苏' }, 'the existing item location is carried over when the user did not pick one');
  assert.equal(uploads, 1);
  assert.equal(result.mode, 'updated');
  assert.equal(result.itemId, 'ITEM-OLD-1');
  assert.equal(result.itemUrl, 'https://www.goofish.com/item?id=ITEM-OLD-1');
  const rows = await store.listProducts(admin.id, { accountId: account.id });
  assert.equal(rows.total, 1, 'no duplicate local row');
  assert.equal(rows.items[0]!.externalProductRef, 'ITEM-OLD-1', 'the xianyu item id stays the same');
  assert.equal(rows.items[0]!.title, '重新上架后的新标题');
  assert.equal(rows.items[0]!.knowledgeBase, '发货话术知识库。');
});

test('a linked product whose xianyu item was deleted fails before uploading and explains the fallback', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-missing');
  const calls: string[] = [];
  let uploads = 0;
  const xianyuStub = {
    uploadChatImage: async () => { uploads += 1; return { success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }; },
    callApi: async (_adminId: string, _accountId: string, api: string) => {
      calls.push(api);
      if (api === 'mtop.idle.pc.idleitem.editDetail') return businessFailure('FAIL_BIZ_ITEM_NOT_FOUND::找不到该商品');
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  await assert.rejects(() => publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id,
    title: '标题', description: '描述', priceMinor: 100, postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-2', traceId: 'trace-relist-2',
  }), (error: unknown) => {
    assert.equal((error as ServiceError).code, 'XIANYU_EDIT_TARGET_MISSING');
    assert.equal((error as ServiceError).statusCode, 409);
    assert.match((error as Error).message, /已不存在/);
    return true;
  });
  assert.deepEqual(calls, ['mtop.idle.pc.idleitem.editDetail']);
  assert.equal(uploads, 0, 'images are not uploaded when the target item is gone');
});

test('publishMode create explicitly publishes a linked product as a new xianyu item and relinks the row', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-create');
  const calls: string[] = [];
  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string) => {
      calls.push(api);
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return ok({ data: { categoryPredictResult: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, cardList: [] } });
      if (api === PRODUCT_PUBLISH_API) return ok({ data: { itemId: 'ITEM-NEW-2' } });
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id, publishMode: 'create',
    title: '标题', description: '描述', priceMinor: 100, postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-3', traceId: 'trace-relist-3',
  });

  assert.deepEqual(calls, [PRODUCT_PROPERTY_RECOMMEND_API, PRODUCT_PUBLISH_API]);
  assert.equal(result.mode, 'created');
  assert.equal(result.itemId, 'ITEM-NEW-2');
  const rows = await store.listProducts(admin.id, { accountId: account.id });
  assert.equal(rows.total, 1, 'still a single local row');
  assert.equal(rows.items[0]!.externalProductRef, 'ITEM-NEW-2');
});

test('a rejected edit surfaces the xianyu message and leaves the local link untouched', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-rejected');
  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string) => {
      if (api === 'mtop.idle.pc.idleitem.editDetail') return ok({ data: { itemId: 'ITEM-OLD-1' } });
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return ok({ data: { categoryPredictResult: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, cardList: [] } });
      if (api === 'mtop.idle.pc.idleitem.edit') return businessFailure('FAIL_BIZ_ITEM_EDIT_DENIED::该商品暂不支持网页编辑');
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  await assert.rejects(() => publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id,
    title: '标题', description: '描述', priceMinor: 100, postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-4', traceId: 'trace-relist-4',
  }), (error: unknown) => {
    assert.equal((error as ServiceError).code, 'XIANYU_PUBLISH_FAILED');
    assert.match((error as Error).message, /该商品暂不支持网页编辑/);
    return true;
  });
  const rows = await store.listProducts(admin.id, { accountId: account.id });
  assert.equal(rows.items[0]!.externalProductRef, 'ITEM-OLD-1');
  assert.equal(rows.items[0]!.title, '旧标题');
});

test('a deleted xianyu item is an expected business error and is not reported as an account failure', async () => {
  const originalFetch = globalThis.fetch;
  const reported: string[] = [];
  let ret = 'FAIL_BIZ_ITEM_NOT_FOUND::找不到该商品';
  globalThis.fetch = async () => new Response(JSON.stringify({ ret: [ret] }), { headers: { 'content-type': 'application/json' } });
  const mtop = new XianyuMtopClient({
    loadCredential: async () => ({ cookieHeader: 'unb=seller-1; _m_h5_tk=start_suffix' }) as never,
    saveCookie: async () => undefined,
    onFailure: async ({ api }) => { reported.push(api); },
  });
  try {
    const expected = await mtop.callApi('admin-1', 'account-1', 'mtop.idle.pc.idleitem.editDetail', '1.0', { itemId: '1' }, {}, { expectedBusinessErrors: ['FAIL_BIZ_ITEM_NOT_FOUND'] });
    assert.equal(expected.success, false);
    assert.equal(expected.message, 'FAIL_BIZ_ITEM_NOT_FOUND::找不到该商品', 'the caller still sees the platform result');
    assert.deepEqual(reported, [], 'an expected object state must not degrade the account');

    const unexpected = await mtop.callApi('admin-1', 'account-1', 'mtop.idle.pc.idleitem.editDetail', '1.0', { itemId: '1' });
    assert.equal(unexpected.success, false);
    assert.deepEqual(reported, ['mtop.idle.pc.idleitem.editDetail'], 'other business errors keep the existing failure reporting');

    ret = 'FAIL_BIZ_ITEM_EDIT_DENIED::该商品暂不支持网页编辑';
    const itemLevel = await mtop.callApi('admin-1', 'account-1', 'mtop.idle.pc.idleitem.edit', '1.0', { itemId: '1' }, {}, { expectedBusinessErrors: ['FAIL_BIZ'] });
    assert.equal(itemLevel.success, false);
    assert.equal(itemLevel.message, ret, 'the caller still sees the platform rejection');
    assert.deepEqual(reported, ['mtop.idle.pc.idleitem.editDetail'], 'a prefix matches every item-level business rejection');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an update keeps the location the user picks instead of the existing item location', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-location');
  let editData: Record<string, unknown> | undefined;
  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string, _version: string, data: Record<string, unknown>) => {
      if (api === 'mtop.idle.pc.idleitem.editDetail') return ok({ data: { itemId: 'ITEM-OLD-1', itemAddrDTO: { city: '南京', prov: '江苏' } } });
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return ok({ data: { categoryPredictResult: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, cardList: [] } });
      if (api === 'mtop.idle.pc.idleitem.edit') { editData = data; return ok({ data: { itemId: 'ITEM-OLD-1' } }); }
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id,
    title: '标题', description: '描述', priceMinor: 100, postageMode: 'free', location: { province: '广东省', city: '深圳市', poiName: '深圳湾公园' },
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-5', traceId: 'trace-relist-5',
  });

  assert.equal(result.mode, 'updated');
  assert.deepEqual(editData!.itemAddrDTO, { city: '深圳市', poiName: '深圳湾公园', prov: '广东省' });
  assert.equal((await store.listProducts(admin.id, { accountId: account.id })).items[0]!.attributes?.publish?.location, '广东省 深圳市 深圳湾公园');
});

test('an update omits the address when neither the user nor the existing item has one', async () => {
  const { store, admin, account, product } = await linkedProductStore('relist-no-address');
  let editData: Record<string, unknown> | undefined;
  const xianyuStub = {
    uploadChatImage: async () => ({ success: true, url: 'https://img.example/pub.jpg', width: 800, height: 600 }),
    callApi: async (_adminId: string, _accountId: string, api: string, _version: string, data: Record<string, unknown>) => {
      if (api === 'mtop.idle.pc.idleitem.editDetail') return ok({ data: { itemId: 'ITEM-OLD-1', itemAddrDTO: { area: '', city: '', divisionId: '', gps: '', poiId: '', poiName: '', prov: '' } } });
      if (api === PRODUCT_PROPERTY_RECOMMEND_API) return ok({ data: { categoryPredictResult: { catId: '50023914', catName: '电子资料', channelCatId: '202036301' }, cardList: [] } });
      if (api === 'mtop.idle.pc.idleitem.edit') { editData = data; return ok({ data: {} }); }
      throw new Error(`unexpected api: ${api}`);
    },
  };
  const audit = async () => 'audit-id';
  const publisher = new ProductPublishService(xianyuStub as never, new ProductService(store, audit), async () => undefined, audit);

  const result = await publisher.publish({
    adminId: admin.id, accountId: account.id, productId: product.id,
    title: '标题', description: '描述', priceMinor: 100, postageMode: 'free',
    images: [{ filename: '0.jpg', contentType: 'image/jpeg', data: Buffer.from('fake') }],
    requestId: 'req-relist-6', traceId: 'trace-relist-6',
  });

  assert.equal('itemAddrDTO' in editData!, false);
  // 闲鱼未回传 ID 时沿用已知的目标商品，不把成功当失败。
  assert.equal(result.mode, 'updated');
  assert.equal(result.itemId, 'ITEM-OLD-1');
});
