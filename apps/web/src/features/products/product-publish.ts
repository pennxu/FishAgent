import type { ProductPublishImageMeta, ProductPublishMeta, ProductVM } from './types';

export type PublishAttachment = ProductPublishImageMeta & {
  id: string;
  url: string;
  file?: File;
};

export type ProductPostageMode = 'free' | 'distance' | 'fixed' | 'none';

export type ProductPublishSpec = {
  label: string;
  value: string;
  source: 'description' | 'image' | 'official';
};

export type ProductPublishSpecOption = {
  valueId?: string;
  valueName?: string;
  text: string;
  channelCatId?: string;
  catId?: string;
  catName?: string;
  tbCatId?: string;
};

export type ProductPublishSpecPreview = {
  propertyId: string;
  propertyName: string;
  selected?: ProductPublishSpecOption;
  options: ProductPublishSpecOption[];
};

export type ProductPublishSpecOverride = ProductPublishSpecOption & {
  propertyId: string;
  propertyName: string;
};

export type ProductPublishFormValues = {
  accountId: string;
  title: string;
  description: string;
  categoryCode: string;
  priceMinor: string;
  priceYuan: string;
  originalPriceYuan: string;
  postageMode: ProductPostageMode;
  postageYuan: string;
  location: string;
  attachments: PublishAttachment[];
  specOverrides?: ProductPublishSpecOverride[];
};

export const DEFAULT_PRODUCT_DESCRIPTION = '全新降噪蓝牙耳机 Pro，通勤和居家都适合。\n• 主动降噪，地铁 / 飞机环境更安静\n• 单次续航约 8 小时，充电盒可补电 3 次\n• 支持双设备连接，Type-C 充电\n\n成色：全新未拆封｜发货：24 小时内';

export function formatYuan(minor?: number): string {
  return minor === undefined ? '' : (minor / 100).toFixed(2).replace(/\.00$/, '');
}

export function yuanToMinor(value?: string): number | undefined {
  if (!value?.trim()) return undefined;
  const numeric = Number(value.trim());
  return Number.isFinite(numeric) && numeric >= 0 ? Math.round(numeric * 100) : undefined;
}

export function inferProductCategory(title: string, description: string): { code: string; label: string; hint: string } {
  const text = `${title} ${description}`;
  if (/耳机|蓝牙|降噪|音箱/u.test(text)) return { code: 'digital.audio', label: '数码 › 耳机 / 音箱', hint: '已根据商品描述自动选择' };
  if (/收纳|家居|盒子/u.test(text)) return { code: 'home.storage', label: '家居 › 收纳', hint: '已根据商品描述自动选择' };
  if (/保温杯|水杯|杯子/u.test(text)) return { code: 'home.kitchen', label: '家居 › 厨具 / 水具', hint: '已根据商品描述自动选择' };
  return { code: '', label: '待识别', hint: '继续完善标题或描述后自动选择' };
}

export function inferProductSpecs(title: string, description: string, attachments: PublishAttachment[]): ProductPublishSpec[] {
  const text = `${title} ${description}`.trim();
  const specs: ProductPublishSpec[] = [];
  const category = inferProductCategory(title, description);
  if (category.label !== '待识别') specs.push({ label: '类目', value: category.label, source: 'official' });
  const condition = text.match(/全新未拆封|全新|九成新|八成新|二手|轻微使用痕迹/u)?.[0];
  if (condition) specs.push({ label: '成色', value: condition, source: 'description' });
  const size = text.match(/(?:尺码|码数)\s*[:：]?\s*(XS|S|M|L|XL|XXL|均码)/iu)?.[1] ?? text.match(/\b(XXL|XL|XS|M|L|S)\b/u)?.[1];
  if (size) specs.push({ label: '尺码', value: size.toUpperCase(), source: 'description' });
  const color = text.match(/(?:颜色|色系)\s*[:：]?\s*(黑色|白色|蓝色|红色|粉色|绿色|灰色|米色|杏色)/u)?.[1];
  if (color) specs.push({ label: '颜色', value: color, source: 'description' });
  if (attachments.length > 0) specs.push({ label: '图片', value: `${attachments.length} 张，发布时交给闲鱼官方识别`, source: 'image' });
  if (specs.length === 0) specs.push({ label: '规格', value: '补充图片或描述后自动确认', source: 'official' });
  return specs;
}

export function shouldPreviewOfficialSpecifications(input: Pick<ProductPublishFormValues, 'accountId' | 'title' | 'description' | 'attachments'>): boolean {
  return Boolean(input.accountId.trim() && input.title.trim() && input.description.trim() && input.attachments.some((attachment) => Boolean(attachment.file || (typeof attachment.url === 'string' && /^https?:\/\//i.test(attachment.url)))));
}

function normalizePostageMode(value: unknown): ProductPostageMode {
  if (value === 'distance') return 'distance';
  if (value === 'fixed' || value === 'buyer') return 'fixed';
  if (value === 'none') return 'none';
  return 'free';
}

export function publishMetaFromProduct(product?: ProductVM | null): ProductPublishMeta {
  const raw = product?.attributesJson?.publish;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const value = raw as Record<string, unknown>;
  return {
    originalPriceMinor: typeof value.originalPriceMinor === 'number' ? value.originalPriceMinor : undefined,
    postageMode: normalizePostageMode(value.postageMode),
    postageMinor: typeof value.postageMinor === 'number' ? value.postageMinor : undefined,
    location: typeof value.location === 'string' ? value.location : undefined,
    images: [
      ...(Array.isArray(value.images) ? value.images.filter((item): item is ProductPublishImageMeta => Boolean(item && typeof item === 'object' && typeof (item as ProductPublishImageMeta).name === 'string' && typeof (item as ProductPublishImageMeta).mimeType === 'string')) : []),
      ...(Array.isArray(value.imageUrls) ? (value.imageUrls as unknown[]).filter((item): item is string => typeof item === 'string' && /^https?:\/\//i.test(item)).map((url, index) => ({ name: `image-${index + 1}.jpg`, mimeType: 'image/jpeg', url })) : []),
    ],
  };
}

/** 闲鱼平台标题上限：30 个字（汉字按 1 个字计）。 */
export const XIANYU_TITLE_MAX_CHARS = 30;

export function publishTitleError(title: string): string | undefined {
  const length = Array.from(title.trim()).length;
  return length > XIANYU_TITLE_MAX_CHARS ? `闲鱼标题最多 ${XIANYU_TITLE_MAX_CHARS} 个字，当前 ${length} 个字，请精简后再发布。` : undefined;
}

/** 把草稿里保存的 base64 图片物化成真实 File：发布校验、官方分类/规格预览和
 *  上传表单都以 File 为准，恢复出来的图片若不带 File 会被当成"没有图"。 */
export function fileFromDataUrl(attachment: PublishAttachment): File | undefined {
  if (!attachment.dataUrl) return undefined;
  const comma = attachment.dataUrl.indexOf(',');
  if (comma < 0) return undefined;
  const mime = attachment.dataUrl.slice(5, comma).split(';')[0] || attachment.mimeType || 'image/jpeg';
  try {
    const binary = atob(attachment.dataUrl.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    return new File([bytes], attachment.name || 'image.jpg', { type: mime });
  } catch {
    return undefined;
  }
}

/** 发布确认弹层的文案：已关联闲鱼商品时明确说明是“更新原商品、商品 ID 不变”，否则是“新建”。 */
export function publishConfirmationCopy(linkedItemId: string, input: { priceYuan: string; location: string }): { title: string; body: string; confirm: string } {
  const price = `价格 ¥${input.priceYuan || '0'}`;
  const location = `所在地 ${input.location.trim() || '未设置'}`;
  if (linkedItemId) {
    return {
      title: '确认更新闲鱼原商品？',
      body: `将更新闲鱼上的原商品 ${linkedItemId}，商品 ID 不变，不会在闲鱼上新建商品。${price}，${location}。`,
      confirm: '确认更新原商品',
    };
  }
  return {
    title: '确认发布到闲鱼？',
    body: `将使用当前账号发布 1 个商品，${price}，库存按闲鱼官方逻辑处理，${location}。确认后会进入服务端发布队列。`,
    confirm: '确认发布',
  };
}

export function createInitialProductPublishValues(accountId?: string, product?: ProductVM | null): ProductPublishFormValues {
  const meta = publishMetaFromProduct(product);
  const category = inferProductCategory(product?.title ?? '', product?.description ?? '');
  return {
    accountId: product?.accountId ?? accountId ?? '',
    title: product?.title ?? '',
    description: product?.description ?? '',
    categoryCode: product?.categoryCode ?? category.code,
    priceMinor: product?.priceMinor === undefined ? '' : String(product.priceMinor),
    priceYuan: formatYuan(product?.priceMinor),
    originalPriceYuan: formatYuan(meta.originalPriceMinor),
    postageMode: normalizePostageMode(meta.postageMode),
    postageYuan: formatYuan(meta.postageMinor),
    location: meta.location ?? '',
    attachments: (meta.images ?? []).flatMap((image, index) => {
      if (typeof image.dataUrl === 'string' && image.dataUrl.startsWith('data:')) {
        const attachment: PublishAttachment = { ...image, id: `restored-${index}-${image.name}`, url: image.dataUrl };
        const file = fileFromDataUrl(attachment);
        return [file ? { ...attachment, file } : attachment];
      }
      // 重新上架：系统发布的商品图片以闲鱼 CDN URL 保存，直接作为附件恢复（发布时由服务端代为下载）。
      if (typeof image.url === 'string' && /^https?:\/\//i.test(image.url)) {
        return [{ ...image, id: `restored-url-${index}-${image.name}`, url: image.url }];
      }
      return [];
    }),
  };
}

export function serializeAttachments(attachments: PublishAttachment[]): ProductPublishImageMeta[] {
  // dataUrl 附件：url 是同一个 base64，剥离避免成倍膨胀；
  // CDN URL 附件（重新上架场景）：url 必须保留，否则保存草稿后图片丢失。
  return attachments.map(({ id: _id, file: _file, url, ...meta }) => (meta.dataUrl || !url || !/^https?:\/\//i.test(url)) ? meta : { ...meta, url });
}
