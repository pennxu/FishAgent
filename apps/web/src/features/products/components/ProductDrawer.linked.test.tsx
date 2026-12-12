import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ProductVM } from '../types';
import { ProductDrawer } from './ProductDrawer';

const linkedProduct: ProductVM = {
  id: 'product-1',
  accountId: 'account-1',
  title: '语文全套视频课件',
  description: '拍下秒发网盘链接。',
  externalProductRef: '1108222508817',
  attributesJson: { publish: { postageMode: 'free', imageUrls: [{ name: 'a.jpg', mimeType: 'image/jpeg', url: 'https://img.alicdn.com/a.jpg' }] } },
  configVersion: 20,
  priceMinor: 1,
  status: 'published',
  createdAt: '2026-12-09T13:11:03.000Z',
  updatedAt: '2026-12-10T15:44:11.000Z',
  skuCount: 0,
  assetCount: 4,
};

const noop = vi.fn(async () => false);
const preview = vi.fn(async () => ({ category: { catId: 'c', catName: '电子资料', channelCatId: 'c' }, specs: [], imageUrls: ['https://img.alicdn.com/a.jpg'], replay: { source: 'test', steps: [] } }));
function render(product: ProductVM | undefined, error: Parameters<typeof ProductDrawer>[0]['error']) {
  return renderToStaticMarkup(createElement(ProductDrawer, {
    mode: product ? 'edit' : 'create', accountId: 'account-1', product, error, saving: false, onClose: vi.fn(),
    onCreate: noop, onUpdate: noop, onPublish: noop, previewProduct: preview, optimizeDescription: async () => ({ description: 'x' }),
  }));
}

describe('product drawer publish target', () => {
  it('states that a linked product updates the existing xianyu item instead of creating a new one', () => {
    const html = render(linkedProduct, null);
    expect(html).toContain('已发布 · 闲鱼商品 1108222508817');
    expect(html).not.toContain('草稿 · 未发布');
    expect(html).toContain('该商品已关联闲鱼商品 1108222508817，发布会更新原商品');
    expect(html).toContain('不会重复新建');
    expect(html).not.toContain('改为新建发布');
  });

  it('offers an explicit new-listing fallback only when the original item is gone', () => {
    const html = render(linkedProduct, { code: 'EDIT_TARGET_MISSING', message: '原闲鱼商品已不存在。', retryable: false });
    expect(html).toContain('原闲鱼商品 1108222508817 已不存在');
    expect(html).toContain('改为新建发布');
    const otherFailure = render(linkedProduct, { code: 'SYNC_FAILED', message: '闲鱼拒绝了请求。', retryable: true });
    expect(otherFailure).not.toContain('改为新建发布');
  });

  it('keeps the new-listing wording for an unlinked draft', () => {
    const html = render(undefined, null);
    expect(html).toContain('草稿 · 未发布');
    expect(html).toContain('发布后会立即同步到闲鱼');
    expect(html).not.toContain('已发布 · 闲鱼商品');
  });
});
