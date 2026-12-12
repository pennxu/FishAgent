import type { ProductRecord } from './domain.js';
import { ServiceError, ProductService } from './services.js';
import type { ModelClient, ModelMessage } from './pi-runtime.js';
import { XianyuMtopClient, type MtopResult } from './xianyu-mtop.js';

export const PRODUCT_PUBLISH_API = 'mtop.idle.pc.idleitem.publish';
/** 闲鱼网页版“编辑已有商品”：入参与发布一致，仅多一个 itemId（取自官方发布页脚本）。 */
export const PRODUCT_EDIT_API = 'mtop.idle.pc.idleitem.edit';
export const PRODUCT_EDIT_DETAIL_API = 'mtop.idle.pc.idleitem.editDetail';
export const PRODUCT_PROPERTY_RECOMMEND_API = 'mtop.taobao.idle.kgraph.property.recommend';
export const XIANYU_ITEM_NOT_FOUND = 'FAIL_BIZ_ITEM_NOT_FOUND';
const DEFAULT_PUBLISH_CATEGORY = { catId: '50023914', catName: '电子资料', channelCatId: '202036301' } as const;

export type ProductPostageMode = 'free' | 'distance' | 'fixed' | 'none';
/**
 * auto（默认）：商品已关联闲鱼商品且原商品仍存在时更新原商品，否则新建；
 * create：即使已关联也新建一个闲鱼商品（原商品继续留在闲鱼上）。
 */
export type ProductPublishMode = 'auto' | 'create';

export interface ProductPublishImageInput {
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface ProductPublishLocationInput {
  area?: string;
  aoiId?: string;
  aoiName?: string;
  addressType?: number;
  cainiaoDivision?: string;
  city?: string;
  divisionId?: string;
  longitude?: number;
  latitude?: number;
  poiId?: string;
  poiName?: string;
  province?: string;
}

export interface ProductPublishInput {
  adminId: string;
  accountId: string;
  /** 复用已有本地商品行发布/更新：不新建商品行，保留知识库与自动化配置。 */
  productId?: string;
  publishMode?: ProductPublishMode;
  title: string;
  description: string;
  categoryCode?: string;
  priceMinor: number;
  originalPriceMinor?: number;
  postageMode: ProductPostageMode;
  postageMinor?: number;
  location?: ProductPublishLocationInput;
  images: ProductPublishImageInput[];
  specOverrides?: ProductPublishSpecOverride[];
  requestId: string;
  traceId: string;
}

export interface ProductPublishSpecOption {
  valueId?: string;
  valueName?: string;
  text: string;
  channelCatId?: string;
  catId?: string;
  catName?: string;
  tbCatId?: string;
}

export interface ProductPublishSpecPreview {
  propertyId: string;
  propertyName: string;
  selected?: ProductPublishSpecOption;
  options: ProductPublishSpecOption[];
}

export interface ProductPublishSpecOverride extends ProductPublishSpecOption {
  propertyId: string;
  propertyName: string;
}

export interface ProductPublishPreviewInput {
  adminId: string;
  accountId: string;
  title: string;
  description: string;
  images: ProductPublishImageInput[];
  requestId: string;
  traceId: string;
}

export interface ProductPublishPreviewResult {
  category: { catId: string; catName: string; channelCatId: string; tbCatId?: string };
  specs: ProductPublishSpecPreview[];
  imageUrls: string[];
  replay: ProductPublishResult['replay'];
}

export interface ProductPublishResult {
  product: ProductRecord;
  /** updated：更新了原闲鱼商品（商品 ID 不变）；created：新建了一个闲鱼商品。 */
  mode: 'created' | 'updated';
  itemId: string;
  itemUrl: string;
  category: { catId: string; catName: string; channelCatId: string; tbCatId?: string };
  postageMode: ProductPostageMode;
  imageUrls: string[];
  replay: {
    source: 'reference-project';
    steps: Array<{ api: string; status: 'succeeded' | 'skipped' }>;
  };
}

export interface ProductDescriptionOptimizeInput {
  adminId: string;
  accountId: string;
  title: string;
  description: string;
  requestId: string;
  traceId: string;
}

export interface ProductPublishImageFileInput { filename: string; contentType: string; data: Buffer }

/** 重新上架场景：商品属性里存的是上次发布的闲鱼图片 URL（而非 base64）。
 *  前端把这些 URL 随表单带上，由服务端代为下载后走统一上传链路。 */
export async function fetchPublishImagesFromUrls(value: unknown, fetchImpl: typeof fetch = fetch): Promise<ProductPublishImageFileInput[]> {
  let list: unknown = value;
  // 表单字段以 JSON 字符串（或逗号分隔）传输，这里统一还原成数组。
  if (typeof list === 'string') {
    const trimmed = list.trim();
    if (trimmed.startsWith('[')) {
      try { list = JSON.parse(trimmed); } catch { list = trimmed.split(',').map((item) => item.trim()); }
    } else if (trimmed.includes(',')) list = trimmed.split(',').map((item) => item.trim());
    else list = trimmed ? [trimmed] : [];
  }
  const items = Array.isArray(list) ? list : list ? [list] : [];
  const urls = items.map((item) => String(item ?? '').trim()).filter((url) => /^https?:\/\//i.test(url)).slice(0, 9);
  const results = await Promise.all(urls.map(async (url, index): Promise<ProductPublishImageFileInput | undefined> => {
    try {
      const response = await fetchImpl(url, { headers: { referer: 'https://www.goofish.com/' }, signal: AbortSignal.timeout(15_000) });
      if (!response.ok) return undefined;
      const contentType = (response.headers.get('content-type') ?? 'image/jpeg').split(';')[0].trim();
      if (!contentType.startsWith('image/')) return undefined;
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length === 0) return undefined;
      const rawName = decodeURIComponent(url.split('/').pop()?.split('?')[0] || '');
      const filename = /\.[a-z0-9]{2,5}$/i.test(rawName) ? rawName : `${rawName || `image-${index + 1}`}.jpg`;
      return { filename, contentType, data };
    } catch {
      // 单张下载失败跳过，剩余图片继续；全部失败时发布校验会以“图片不足”报错。
      return undefined;
    }
  }));
  return results.filter((item): item is ProductPublishImageFileInput => Boolean(item));
}

export class ProductPublishService {
  constructor(
    private readonly xianyu: XianyuMtopClient,
    private readonly products: ProductService,
    private readonly resolveModelClient: (adminId: string, accountId: string) => Promise<ModelClient | undefined>,
    private readonly audit: (input: { actorId: string; action: string; targetRef?: string; requestId: string; traceId: string; payload: unknown; accountId?: string }) => Promise<string>,
  ) {}

  async preview(input: ProductPublishPreviewInput): Promise<ProductPublishPreviewResult> {
    validatePreviewInput(input);
    const prepared = await this.prepareRecommendation(input);
    return {
      category: prepared.category,
      specs: readSpecPreviews(prepared.recommendation, prepared.category),
      imageUrls: prepared.uploaded.map((image) => image.url),
      replay: { source: 'reference-project', steps: prepared.steps },
    };
  }

  async publish(input: ProductPublishInput): Promise<ProductPublishResult> {
    validatePublishInput(input);
    const target = await this.resolvePublishTarget(input);
    const prepared = await this.prepareRecommendation(input);
    const { uploaded, steps, category } = prepared;
    const normalizedCategoryPayload = applySpecOverrides(prepared.recommendation, input.specOverrides, category);
    const requestParams = {
      spm_cnt: 'a21ybx.publish.0.0',
      spm_pre: 'a21ybx.home.sidebar.1.46413da6EPl7v5',
      log_id: '46413da6EPl7v5',
    };
    const api = target.kind === 'edit' ? PRODUCT_EDIT_API : PRODUCT_PUBLISH_API;
    // 官方网页编辑表单始终回传原商品所在地：用户没有重新选择地点时沿用，避免更新后所在地丢失。
    const location = input.location ?? (target.kind === 'edit' ? target.address : undefined);
    const payload = buildPublishPayload({ ...input, location }, uploaded, normalizedCategoryPayload, category);
    const response = target.kind === 'edit'
      // 官方网页编辑请求 = 发布入参 + itemId，并带上基础参数 quantity:"1"（非多规格商品固定 1 件，
      // 已卖空的商品据此恢复为 1 件在售）。闲鱼对单个商品的业务拒绝（如该商品不支持网页编辑）
      // 属于对象级结果，由页面直接提示，不记为账号异常。
      ? await this.xianyu.callApi(input.adminId, input.accountId, api, '1.0', { ...payload, itemId: target.itemId, quantity: '1' }, requestParams, { expectedBusinessErrors: ['FAIL_BIZ'] })
      : await this.xianyu.callApi(input.adminId, input.accountId, api, '1.0', payload, requestParams);
    if (!response.success) throw externalPublishError(response, target.kind === 'edit' ? '闲鱼商品更新失败' : '闲鱼商品发布失败');
    steps.push({ api, status: 'succeeded' });
    const responseItemId = findStringDeep(response.response?.data, 'itemId', 'item_id', 'itemID', 'id') ?? findStringDeep(response.response, 'itemId', 'item_id', 'itemID');
    // 更新原商品时目标 ID 已知，闲鱼未回传 ID 也不算失败；新建必须以闲鱼返回的 ID 为准。
    const itemId = target.kind === 'edit' ? responseItemId || target.itemId : responseItemId;
    if (!itemId) throw new ServiceError(502, 'XIANYU_PUBLISH_RESULT_MISSING', '闲鱼发布成功但未返回商品 ID');

    const itemUrl = `https://www.goofish.com/item?id=${encodeURIComponent(itemId)}`;
    const imageUrls = uploaded.map((item) => item.url);
    const publishAttributes = {
      publish: {
        originalPriceMinor: input.originalPriceMinor,
        postageMode: input.postageMode,
        postageMinor: input.postageMinor,
        location: locationLabel(location),
        imageUrls,
        category,
        replaySteps: steps,
      },
    };
    const existing = target.product;
    let product: ProductRecord;
    if (existing) {
      // 复用已有商品行（回填/保留闲鱼编号、置为 published），保留知识库等既有数据，
      // 避免"草稿 + 发布副本"双行重复。
      product = await this.products.update({
        adminId: input.adminId,
        productId: existing.id,
        accountId: input.accountId,
        expectedConfigVersion: existing.configVersion,
        patch: {
          externalProductRef: itemId,
          title: input.title.trim(),
          description: input.description.trim(),
          categoryCode: input.categoryCode ?? category.catId,
          priceMinor: input.priceMinor,
          status: 'published',
          attributes: publishAttributes,
        },
        requestId: input.requestId,
        traceId: input.traceId,
      });
    } else {
      product = await this.products.create({
        adminId: input.adminId,
        accountId: input.accountId,
        externalProductRef: itemId,
        title: input.title.trim(),
        description: input.description.trim(),
        categoryCode: input.categoryCode ?? category.catId,
        priceMinor: input.priceMinor,
        status: 'published',
        attributesJson: publishAttributes,
        requestId: input.requestId,
        traceId: input.traceId,
      });
    }
    const mode = target.kind === 'edit' ? 'updated' : 'created';
    await this.audit({ actorId: input.adminId, action: 'product.published', targetRef: product.id, requestId: input.requestId, traceId: input.traceId, accountId: input.accountId, payload: { itemId, itemUrl, mode, previousItemId: mode === 'created' && existing?.externalProductRef && existing.externalProductRef !== itemId ? existing.externalProductRef : undefined, priceMinor: input.priceMinor, postageMode: input.postageMode, imageCount: imageUrls.length, replaySteps: steps } });
    return { product, mode, itemId, itemUrl, category, postageMode: input.postageMode, imageUrls, replay: { source: 'reference-project', steps } };
  }

  /**
   * 决定这次发布是“更新原闲鱼商品”还是“新建”：
   * 已关联闲鱼商品的商品行默认走更新（商品 ID 不变，不会在闲鱼上多出一个新商品）。
   */
  private async resolvePublishTarget(input: ProductPublishInput): Promise<
    | { kind: 'edit'; itemId: string; product: ProductRecord; address?: ProductPublishLocationInput }
    | { kind: 'create'; product?: ProductRecord }
  > {
    if (!input.productId) return { kind: 'create' };
    const existing = await this.products.get(input.adminId, input.productId);
    if (existing.accountId !== input.accountId) throw new ServiceError(403, 'FORBIDDEN', 'account scope required');
    if (input.publishMode === 'create') return { kind: 'create', product: existing };
    const itemId = existing.externalProductRef?.trim();
    if (!itemId) return { kind: 'create', product: existing };
    // 先确认原商品仍在，避免图片全部上传完才发现无法更新；商品已删除属于预期内的对象状态，
    // 不计入账号健康。
    const detail = await this.xianyu.callApi(input.adminId, input.accountId, PRODUCT_EDIT_DETAIL_API, '1.0', { itemId }, { spm_cnt: 'a21ybx.publish.0.0' }, { expectedBusinessErrors: [XIANYU_ITEM_NOT_FOUND] });
    if (!detail.success) {
      if (businessErrorCode(detail) === XIANYU_ITEM_NOT_FOUND) {
        throw new ServiceError(409, 'XIANYU_EDIT_TARGET_MISSING', '原闲鱼商品已不存在（找不到该商品），无法更新。可改为重新发布为新商品。', { errorCode: XIANYU_ITEM_NOT_FOUND, itemId });
      }
      throw externalPublishError(detail, '闲鱼商品更新失败');
    }
    return { kind: 'edit', itemId, product: existing, address: existingItemAddress(record(detail.response?.data).itemAddrDTO) };
  }

  private async prepareRecommendation(input: ProductPublishInput | ProductPublishPreviewInput): Promise<{
    uploaded: Array<{ url: string; width: number; height: number }>;
    recommendation: Record<string, unknown>;
    category: { catId: string; catName: string; channelCatId: string; tbCatId?: string };
    steps: ProductPublishResult['replay']['steps'];
  }> {
    const uploaded: Array<{ url: string; width: number; height: number }> = [];
    const steps: ProductPublishResult['replay']['steps'] = [];
    for (const image of input.images) {
      const uploadedImage = await this.xianyu.uploadChatImage(input.adminId, input.accountId, image.filename, image.contentType, image.data);
      if (!uploadedImage.success || !uploadedImage.url) throw externalPublishError(uploadedImage, '商品图片上传失败');
      uploaded.push({ url: uploadedImage.url, width: uploadedImage.width ?? 800, height: uploadedImage.height ?? 600 });
    }
    steps.push({ api: 'stream-upload.goofish.com/api/upload.api', status: 'succeeded' });
    const recommendation = await this.xianyu.callApi(input.adminId, input.accountId, PRODUCT_PROPERTY_RECOMMEND_API, '2.0', buildRecommendPayload(input, uploaded), {
      spm_cnt: 'a21ybx.publish.0.0',
      spm_pre: 'a21ybx.item.sidebar.1.67321598K9Vgx8',
      log_id: '67321598K9Vgx8',
    });
    if (!recommendation.success) throw externalPublishError(recommendation, recommendation.accountInvalid ? '闲鱼账号登录态已失效' : '闲鱼属性规格推荐失败');
    const categoryPayload = record(recommendation.response?.data);
    const category = resolveCategory(categoryPayload, 'categoryCode' in input && typeof input.categoryCode === 'string' ? input.categoryCode : undefined);
    const normalizedCategoryPayload = normalizeCategoryPayload(categoryPayload, category);
    steps.push({ api: PRODUCT_PROPERTY_RECOMMEND_API, status: 'succeeded' });
    return { uploaded, recommendation: normalizedCategoryPayload, category, steps };
  }

  async optimizeDescription(input: ProductDescriptionOptimizeInput): Promise<{ description: string; title?: string; provider: string; model: string }> {
    const title = input.title.trim();
    const description = input.description.trim();
    if (!title && !description) throw new ServiceError(422, 'VALIDATION_FAILED', 'title or description is required');
    const client = await this.resolveModelClient(input.adminId, input.accountId);
    if (!client) throw new ServiceError(409, 'MODEL_PROVIDER_NOT_CONFIGURED', '请先在配置页设置当前账号的模型 Provider');
    const baseMessages: ModelMessage[] = [
      { role: 'system', content: '你是闲鱼商品文案编辑。只输出一个 JSON 对象，禁止解释过程、禁止 Markdown 代码块、禁止在 JSON 前后添加任何文字。输出格式示例：{"title":"初高中语文全套视频课件","description":"全新全套，拍下秒发网盘链接，含售后答疑。"}。title 规则：不超过 30 个字（含标点），保留核心卖点关键词，自然易读不堆砌；description 规则：可直接发布的中文商品描述，不虚构参数，保留用户提供的事实，补齐卖点、成色、适用场景和发货说明，控制在 2000 字以内。' },
      { role: 'user', content: `商品标题：${title || '暂无'}\n当前描述：${description || '暂无'}\n请同时优化标题与商品描述，并按要求返回 JSON。` },
    ];
    let result = await client.complete({ messages: baseMessages });
    let optimized = result.content.trim();
    let parsed = parseJsonObject(optimized);
    if (!parsed || typeof parsed.title !== 'string') {
      // 部分 chat 模型不遵循 JSON 指令：带着上一次输出重试一次，明确只收 JSON。
      result = await client.complete({
        messages: [
          ...baseMessages,
          { role: 'assistant', content: optimized.slice(0, 2000) },
          { role: 'user', content: '你上一次的输出不符合要求。请重新只输出一个 JSON 对象：{"title":"不超过30字的标题","description":"优化后的描述"}，不要输出任何其他文字或代码块标记。' },
        ],
      });
      optimized = result.content.trim();
      parsed = parseJsonObject(optimized);
    }
    if (!optimized) throw new ServiceError(502, 'MODEL_PROVIDER_EMPTY', '模型未返回可用文案');
    const optimizedTitle = clampXianyuTitle(typeof parsed?.title === 'string' ? parsed.title.trim() : '');
    const optimizedDescription = (typeof parsed?.description === 'string' && parsed.description.trim()) || optimized;
    await this.audit({ actorId: input.adminId, action: 'product.publish.description_optimized', requestId: input.requestId, traceId: input.traceId, accountId: input.accountId, payload: { title, inputLength: description.length, outputLength: optimizedDescription.length, model: result.model, titleGenerated: Boolean(optimizedTitle) } });
    return {
      description: optimizedDescription.slice(0, 2000),
      ...(optimizedTitle ? { title: optimizedTitle } : {}),
      provider: 'configured',
      model: result.model,
    };
  }
}

function clampXianyuTitle(title: string): string {
  const characters = Array.from(title.trim());
  return characters.length > 30 ? characters.slice(0, 30).join('') : characters.join('');
}

function parseJsonObject(content: string): Record<string, unknown> | undefined {
  const normalized = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = normalized.indexOf('{');
  const end = normalized.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(normalized.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function validatePublishInput(input: ProductPublishInput): void {
  if (!input.accountId.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', 'accountId is required');
  if (!input.title.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', '商品标题不能为空');
  if (!input.description.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能为空');
  if (!Number.isSafeInteger(input.priceMinor) || input.priceMinor <= 0) throw new ServiceError(422, 'VALIDATION_FAILED', '商品价格必须大于 0');
  if (input.originalPriceMinor !== undefined && (!Number.isSafeInteger(input.originalPriceMinor) || input.originalPriceMinor < 0)) throw new ServiceError(422, 'VALIDATION_FAILED', '原价必须是合法金额');
  if (!['free', 'distance', 'fixed', 'none'].includes(input.postageMode)) throw new ServiceError(422, 'VALIDATION_FAILED', '邮费模式无效');
  const postageMinor = input.postageMinor;
  if (input.postageMode === 'fixed' && (typeof postageMinor !== 'number' || !Number.isSafeInteger(postageMinor) || postageMinor < 0)) throw new ServiceError(422, 'VALIDATION_FAILED', '一口价模式必须填写合法邮费');
  if (input.postageMinor !== undefined && (!Number.isSafeInteger(input.postageMinor) || input.postageMinor < 0)) throw new ServiceError(422, 'VALIDATION_FAILED', '邮费必须是合法金额');
  if (input.images.length < 1 || input.images.length > 9) throw new ServiceError(422, 'VALIDATION_FAILED', '商品图片数量必须在 1 到 9 张之间');
}

function validatePreviewInput(input: ProductPublishPreviewInput): void {
  if (!input.accountId.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', 'accountId is required');
  if (!input.title.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', '商品标题不能为空');
  if (!input.description.trim()) throw new ServiceError(422, 'VALIDATION_FAILED', '商品描述不能为空');
  if (input.images.length < 1 || input.images.length > 9) throw new ServiceError(422, 'VALIDATION_FAILED', '商品图片数量必须在 1 到 9 张之间');
}

function buildRecommendPayload(input: Pick<ProductPublishInput | ProductPublishPreviewInput, 'title' | 'description'>, images: Array<{ url: string; width: number; height: number }>): Record<string, unknown> {
  const recommendationText = [input.title.trim(), input.description.trim()].filter(Boolean).join('\n');
  return {
    title: recommendationText,
    lockCpv: false,
    multiSKU: false,
    publishScene: 'mainPublish',
    scene: 'newPublishChoice',
    description: recommendationText,
    uniqueCode: `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`,
    imageInfos: images.map((image, index) => publishImagePayload(image, index === 0)),
  };
}

function buildPublishPayload(input: ProductPublishInput, images: Array<{ url: string; width: number; height: number }>, recommendation: Record<string, unknown>, category: { catId: string; catName: string; channelCatId: string; tbCatId?: string }): Record<string, unknown> {
  const data: Record<string, unknown> = {
    freebies: false,
    itemTypeStr: 'b',
    simpleItem: 'true',
    imageInfoDOList: images.map((image, index) => publishImagePayload(image, index === 0)),
    itemTextDTO: { desc: input.description.trim(), title: input.title.trim(), titleDescSeparate: true },
    itemLabelExtList: publishLabels(recommendation),
    itemPriceDTO: {
      priceInCent: String(input.priceMinor),
      ...(input.originalPriceMinor && input.originalPriceMinor > 0 ? { origPriceInCent: String(input.originalPriceMinor) } : {}),
    },
    userRightsProtocols: [{ enable: false, serviceCode: 'SKILL_PLAY_NO_MIND' }],
    itemPostFeeDTO: postageDto(input.postageMode, input.postageMinor),
    defaultPrice: false,
    itemCatDTO: { ...category, tbCatId: category.tbCatId ?? '' },
    uniqueCode: `${Date.now()}${Math.floor(Math.random() * 1_000_000)}`,
    sourceId: 'pcMainPublish',
    bizcode: 'pcMainPublish',
    publishScene: 'pcMainPublish',
  };
  if (input.location) {
    const location = input.location;
    data.itemAddrDTO = {
      ...(location.area ? { area: location.area } : {}),
      ...(location.addressType !== undefined ? { addressType: location.addressType } : {}),
      ...(location.aoiId ? { aoiId: location.aoiId } : {}),
      ...(location.aoiName ? { aoiName: location.aoiName } : {}),
      ...(location.cainiaoDivision ? { cainiaoDivision: location.cainiaoDivision } : {}),
      ...(location.city ? { city: location.city } : {}),
      ...(location.divisionId ? { divisionId: location.divisionId } : {}),
      ...(location.latitude !== undefined || location.longitude !== undefined ? { gps: `${location.latitude ?? 0},${location.longitude ?? 0}` } : {}),
      ...(location.poiId ? { poiId: location.poiId } : {}),
      ...(location.poiName ? { poiName: location.poiName } : {}),
      ...(location.province ? { prov: location.province } : {}),
    };
  }
  return data;
}

function locationLabel(location?: ProductPublishLocationInput): string | undefined {
  if (!location) return undefined;
  const label = [location.province, location.city, location.area, location.poiName].filter((value, index, values): value is string => Boolean(value && values.indexOf(value) === index)).join(' ').trim();
  return label || undefined;
}

function applySpecOverrides(payload: Record<string, unknown>, overrides: ProductPublishSpecOverride[] | undefined, category: { catId: string; catName: string; channelCatId: string; tbCatId?: string }): Record<string, unknown> {
  if (!overrides || overrides.length === 0) return payload;
  const cardList = overridesToCardList(overrides, category);
  return cardList.length > 0 ? { ...payload, cardList } : payload;
}

function overridesToCardList(overrides: ProductPublishSpecOverride[], category: { catId: string; catName: string; channelCatId: string; tbCatId?: string }): unknown[] {
  const grouped = new Map<string, { propertyId: string; propertyName: string; valuesList: Record<string, unknown>[] }>();
  for (const override of overrides) {
    const propertyId = stringValue(override.propertyId);
    const propertyName = stringValue(override.propertyName);
    const text = stringValue(override.text);
    if (!propertyId || !propertyName || !text) continue;
    const channelCatId = stringValue(override.channelCatId) || (propertyId === '-10000' ? category.channelCatId : stringValue(override.valueId));
    if (!channelCatId) continue;
    const card = grouped.get(propertyId) ?? { propertyId, propertyName, valuesList: [] };
    card.valuesList.push({
      ...(override.valueId ? { valueId: override.valueId } : {}),
      ...(override.valueName ? { valueName: override.valueName } : {}),
      text,
      channelCatId,
      ...(override.catId || propertyId === '-10000' ? { catId: override.catId ?? category.catId } : {}),
      ...(override.catName || propertyId === '-10000' ? { catName: override.catName ?? category.catName } : {}),
      tbCatId: override.tbCatId ?? (propertyId === '-10000' ? category.tbCatId ?? '' : ''),
      isClicked: true,
    });
    grouped.set(propertyId, card);
  }
  return [...grouped.values()].map((card) => ({ cardData: card }));
}

function readSpecPreviews(payload: Record<string, unknown>, category: { catId: string; catName: string; channelCatId: string; tbCatId?: string }): ProductPublishSpecPreview[] {
  const cards = Array.isArray(payload.cardList) ? payload.cardList : [];
  const previews: ProductPublishSpecPreview[] = [];
  for (const rawCard of cards) {
    const cardData = record(record(rawCard).cardData);
    const propertyId = stringValue(cardData.propertyId);
    const propertyName = stringValue(cardData.propertyName, cardData.title, cardData.name);
    if (!propertyId || !propertyName) continue;
    const rawValues = Array.isArray(cardData.valuesList) ? cardData.valuesList : [];
    const options = rawValues.map((rawValue) => {
      const value = record(rawValue);
      const text = stringValue(value.text, value.catName, value.valueName, value.name);
      if (!text) return undefined;
      return {
        ...(stringValue(value.valueId) ? { valueId: stringValue(value.valueId) } : {}),
        ...(stringValue(value.valueName) ? { valueName: stringValue(value.valueName) } : {}),
        text,
        ...(stringValue(value.channelCatId) ? { channelCatId: stringValue(value.channelCatId) } : {}),
        ...(stringValue(value.catId) ? { catId: stringValue(value.catId) } : {}),
        ...(stringValue(value.catName) ? { catName: stringValue(value.catName) } : {}),
        ...(stringValue(value.tbCatId) ? { tbCatId: stringValue(value.tbCatId) } : {}),
      } as ProductPublishSpecOption;
    }).filter((value): value is ProductPublishSpecOption => Boolean(value)).slice(0, 50);
    const selectedIndex = rawValues.findIndex((value) => isSelected(record(value).isClicked));
    previews.push({ propertyId, propertyName, selected: selectedIndex >= 0 ? options[selectedIndex] : undefined, options });
  }
  if (!previews.some((item) => item.propertyId === '-10000')) {
    const categoryOption: ProductPublishSpecOption = { text: category.catName, catId: category.catId, catName: category.catName, channelCatId: category.channelCatId, ...(category.tbCatId ? { tbCatId: category.tbCatId } : {}) };
    previews.unshift({ propertyId: '-10000', propertyName: '分类', selected: categoryOption, options: [categoryOption] });
  }
  return previews;
}

function postageDto(mode: ProductPostageMode, postageMinor?: number): Record<string, unknown> {
  const normalizedPostageMinor = postageMinor ?? 0;
  switch (mode) {
    case 'free': return { canFreeShipping: true, supportFreight: true, onlyTakeSelf: false };
    case 'distance': return { canFreeShipping: false, supportFreight: true, onlyTakeSelf: false, templateId: '-100' };
    case 'fixed': return { canFreeShipping: false, supportFreight: true, onlyTakeSelf: false, postPriceInCent: String(normalizedPostageMinor), templateId: '0' };
    case 'none': return { canFreeShipping: false, supportFreight: false, onlyTakeSelf: true, templateId: '0' };
  }
}

function publishImagePayload(image: { url: string; width: number; height: number }, major: boolean): Record<string, unknown> {
  return { extraInfo: { isH: 'false', isT: 'false', raw: 'false' }, isQrCode: false, url: image.url, heightSize: image.height, widthSize: image.width, major, type: 0, status: 'done' };
}

function publishLabels(category: Record<string, unknown>): unknown[] {
  const cards = Array.isArray(category.cardList) ? category.cardList : [];
  const out: unknown[] = [];
  for (const rawCard of cards) {
    const cardData = record(record(rawCard).cardData);
    const values = Array.isArray(cardData.valuesList) ? cardData.valuesList : [];
    for (const rawValue of values) {
      const value = record(rawValue);
      if (!isSelected(value.isClicked)) continue;
      const propertyId = stringValue(cardData.propertyId);
      const propertyName = stringValue(cardData.propertyName);
      const channelCatId = stringValue(value.channelCatId);
      const catName = stringValue(value.catName);
      if (!propertyId || !propertyName || !channelCatId || !catName) continue;
      out.push({ channelCateName: catName, valueId: null, channelCateId: channelCatId, valueName: null, tbCatId: stringValue(value.tbCatId) || null, subPropertyId: null, labelType: 'common', subValueId: null, labelId: null, propertyName, isUserClick: '1', isUserCancel: null, from: 'newPublishChoice', propertyId, labelFrom: 'newPublish', text: catName, properties: `${propertyId}##${propertyName}:${channelCatId}##${catName}` });
      break;
    }
  }
  return out;
}

function resolveCategory(payload: Record<string, unknown>, categoryCode?: string): { catId: string; catName: string; channelCatId: string; tbCatId?: string } {
  const predicted = record(payload.categoryPredictResult);
  const selected = categoryFromCards(payload) ?? undefined;
  const fallbackCatId = categoryCode?.trim() && /^\d+$/u.test(categoryCode.trim()) ? categoryCode.trim() : DEFAULT_PUBLISH_CATEGORY.catId;
  const catId = stringValue(predicted.catId) || selected?.catId || fallbackCatId;
  const catName = stringValue(predicted.catName) || selected?.catName || DEFAULT_PUBLISH_CATEGORY.catName;
  const channelCatId = stringValue(predicted.channelCatId) || selected?.channelCatId || DEFAULT_PUBLISH_CATEGORY.channelCatId;
  const tbCatId = stringValue(predicted.tbCatId) || selected?.tbCatId || undefined;
  return { catId, catName, channelCatId, ...(tbCatId ? { tbCatId } : {}) };
}

function normalizeCategoryPayload(payload: Record<string, unknown>, category: { catId: string; catName: string; channelCatId: string; tbCatId?: string }): Record<string, unknown> {
  const next = { ...payload };
  const predicted = record(next.categoryPredictResult);
  if (!stringValue(predicted.catId) || !stringValue(predicted.catName) || !stringValue(predicted.channelCatId)) next.categoryPredictResult = { ...category, tbCatId: category.tbCatId ?? '' };
  if (!hasSelectedCategoryLabel(next)) {
    next.cardList = [
      ...(Array.isArray(next.cardList) ? next.cardList : []),
      {
        cardData: {
          propertyId: '-10000',
          propertyName: '分类',
          valuesList: [{ catId: category.catId, catName: category.catName, channelCatId: category.channelCatId, tbCatId: category.tbCatId ?? '', isClicked: true }],
        },
      },
    ];
  }
  return next;
}

function hasSelectedCategoryLabel(payload: Record<string, unknown>): boolean {
  const cards = Array.isArray(payload.cardList) ? payload.cardList : [];
  return cards.some((rawCard) => {
    const cardData = record(record(rawCard).cardData);
    if (stringValue(cardData.propertyId) !== '-10000') return false;
    return (Array.isArray(cardData.valuesList) ? cardData.valuesList : []).some((rawValue) => {
      const value = record(rawValue);
      return isSelected(value.isClicked) && Boolean(stringValue(value.channelCatId) && stringValue(value.catName));
    });
  });
}

function categoryFromCards(payload: Record<string, unknown>): { catId: string; catName: string; channelCatId: string; tbCatId?: string } | null {
  const cards = Array.isArray(payload.cardList) ? payload.cardList : [];
  for (const rawCard of cards) {
    const cardData = record(record(rawCard).cardData);
    if (stringValue(cardData.propertyId) !== '-10000') continue;
    for (const rawValue of Array.isArray(cardData.valuesList) ? cardData.valuesList : []) {
      const value = record(rawValue);
      if (!isSelected(value.isClicked)) continue;
      const catId = stringValue(value.catId); const catName = stringValue(value.catName); const channelCatId = stringValue(value.channelCatId);
      if (catId && catName && channelCatId) return { catId, catName, channelCatId, ...(stringValue(value.tbCatId) ? { tbCatId: stringValue(value.tbCatId) } : {}) };
    }
  }
  return null;
}

function externalPublishError(result: Pick<MtopResult, 'accountInvalid' | 'errorCode' | 'message'>, fallback: string): ServiceError {
  if (result.accountInvalid) return new ServiceError(409, 'ACCOUNT_REAUTH_REQUIRED', result.message ?? fallback, { errorCode: result.errorCode });
  return new ServiceError(502, 'XIANYU_PUBLISH_FAILED', result.message ?? fallback, { errorCode: result.errorCode });
}

/** 官方网页编辑表单只回传原商品所在地的这几个字段（area/city/divisionId/gps/poiId/poiName/prov）。
 *  全部为空时返回 undefined，与新建发布保持一致（不发送 itemAddrDTO）。 */
function existingItemAddress(value: unknown): ProductPublishLocationInput | undefined {
  const source = record(value);
  const text = (key: string) => stringValue(source[key]);
  const [latitude, longitude] = text('gps').split(',').map(Number);
  const address: ProductPublishLocationInput = {
    area: text('area'),
    city: text('city'),
    divisionId: text('divisionId'),
    ...(Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : {}),
    poiId: text('poiId'),
    poiName: text('poiName'),
    province: text('prov'),
  };
  return Object.values(address).some((item) => item !== undefined && item !== '') ? address : undefined;
}

/** MTOP 业务错误形如 `FAIL_BIZ_ITEM_NOT_FOUND::找不到该商品`，取 `::` 前的错误码。 */
function businessErrorCode(result: Pick<MtopResult, 'message'>): string {
  return String(result.message ?? '').split('::', 1)[0] ?? '';
}

function findStringDeep(root: unknown, ...keys: string[]): string | undefined {
  if (!root || typeof root !== 'object') return undefined;
  if (!Array.isArray(root)) {
    const value = root as Record<string, unknown>;
    for (const key of keys) if (typeof value[key] === 'string' && value[key].trim()) return value[key].trim();
    for (const child of Object.values(value)) { const nested = findStringDeep(child, ...keys); if (nested) return nested; }
  } else {
    for (const child of root) { const nested = findStringDeep(child, ...keys); if (nested) return nested; }
  }
  return undefined;
}

function isSelected(value: unknown): boolean { return value === true || value === 1 || String(value ?? '').trim().toLowerCase() === '1' || String(value ?? '').trim().toLowerCase() === 'true'; }
function stringValue(...values: unknown[]): string {
  for (const value of values) if (typeof value === 'string' && value.trim()) return value.trim();
  return '';
}
function record(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
