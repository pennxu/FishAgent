import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProductMutationError, ProductVM } from '../types';
import type { ProductPublishPreviewVM } from '../api';
import { toDraftInput, toDraftPatch, type ProductFormErrors } from '../validation';
import { createInitialProductPublishValues, inferProductCategory, publishConfirmationCopy, publishTitleError, serializeAttachments, shouldPreviewOfficialSpecifications, type ProductPublishFormValues } from '../product-publish';
import { ProductPublishForm } from './ProductPublishForm';
import { ProductFormStateBoundary } from './ProductFormStateBoundary';

export function ProductDrawer({ mode, accountId, product, error, saving, onClose, onCreate, onUpdate, onPublish, previewProduct, optimizeDescription }: { mode: 'create' | 'edit'; accountId?: string; product?: ProductVM | null; error: ProductMutationError | null; saving: boolean; onClose: () => void; onCreate: (values: ReturnType<typeof toDraftInput>) => Promise<boolean>; onUpdate: (productId: string, patch: ReturnType<typeof toDraftPatch>, version: number) => Promise<boolean>; onPublish: (values: ProductPublishFormValues, productId?: string, options?: { publishMode?: 'create' }) => Promise<boolean>; previewProduct: (values: Pick<ProductPublishFormValues, 'accountId' | 'title' | 'description' | 'attachments'>) => Promise<ProductPublishPreviewVM>; optimizeDescription: (input: { title: string; description: string }) => Promise<{ description: string; title?: string }> }) {
  const initialValues = useMemo<ProductPublishFormValues>(() => createInitialProductPublishValues(accountId, product), [accountId, product]);
  const [values, setValues] = useState<ProductPublishFormValues>(initialValues);
  const [errors, setErrors] = useState<ProductFormErrors>({});
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const [queueState, setQueueState] = useState<'draft' | 'publishing'>('draft');
  const [optimizing, setOptimizing] = useState(false);
  const [officialPreview, setOfficialPreview] = useState<ProductPublishPreviewVM | null>(null);
  const [previewState, setPreviewState] = useState<'idle' | 'loading' | 'success' | 'error'>('idle');
  const previewRequestId = useRef(0);
  // 已关联闲鱼商品时，发布 = 更新原商品（商品 ID 不变），不会在闲鱼上再新建一个。
  const linkedItemId = mode === 'edit' ? product?.externalProductRef?.trim() ?? '' : '';
  const confirmation = publishConfirmationCopy(linkedItemId, { priceYuan: values.priceYuan, location: values.location });

  useEffect(() => { setValues(initialValues); setErrors({}); setConfirmationOpen(false); setQueueState('draft'); setOfficialPreview(null); setPreviewState('idle'); previewRequestId.current += 1; }, [initialValues]);

  useEffect(() => {
    // 传入全部附件：dataUrl 图会在 api 层转 File，URL 图走 imageUrls 由服务端代下载，
    // 预触过滤会把恢复出来的 URL 图排除掉，导致官方分类/规格永远"待识别"。
    const previewAttachments = values.attachments;
    if (!shouldPreviewOfficialSpecifications({ accountId: values.accountId, title: values.title, description: values.description, attachments: previewAttachments })) {
      setOfficialPreview(null);
      setPreviewState('idle');
      return;
    }
    const requestId = ++previewRequestId.current;
    setPreviewState('loading');
    const timer = window.setTimeout(() => {
      void previewProduct({ accountId: values.accountId, title: values.title, description: values.description, attachments: previewAttachments }).then((preview) => {
        if (requestId !== previewRequestId.current) return;
        setOfficialPreview(preview);
        setValues((previous) => {
          const selectedByProperty = new Map((previous.specOverrides ?? []).map((item) => [item.propertyId, item]));
          const nextOverrides = preview.specs.map((spec) => selectedByProperty.get(spec.propertyId) ?? (spec.selected ? { ...spec.selected, propertyId: spec.propertyId, propertyName: spec.propertyName } : undefined)).filter((item): item is NonNullable<typeof item> => Boolean(item));
          return { ...previous, specOverrides: nextOverrides };
        });
        setPreviewState('success');
      }).catch(() => {
        if (requestId !== previewRequestId.current) return;
        setOfficialPreview(null);
        setPreviewState('error');
      });
    }, 450);
    return () => window.clearTimeout(timer);
  }, [previewProduct, values.accountId, values.title, values.description, values.attachments]);

  function update(field: keyof ProductPublishFormValues, value: string) {
    setValues((previous) => {
      const next = { ...previous, [field]: value } as ProductPublishFormValues;
      if (field === 'title' || field === 'description') next.categoryCode = inferProductCategory(next.title, next.description).code;
      return next;
    });
    if (errors[field as keyof ProductFormErrors]) setErrors((previous) => ({ ...previous, [field]: undefined }));
  }

  function draftInput() {
    return toDraftInput({ ...values, publishImages: serializeAttachments(values.attachments) });
  }

  function draftPatch() {
    return toDraftPatch({ ...values, publishImages: serializeAttachments(values.attachments) });
  }

  function validate(requirePublish = false): boolean {
    const nextErrors: ProductFormErrors = {};
    if (!values.accountId.trim()) nextErrors.accountId = '缺少账号上下文，请先在账号管理选择当前账号。';
    if (!values.title.trim()) nextErrors.title = '商品标题不能为空。';
    else { const titleError = publishTitleError(values.title); if (titleError) nextErrors.title = titleError; }
    if (values.description.length > 2000) nextErrors.description = '商品描述不能超过 2000 个字符。';
    if (requirePublish && values.attachments.filter((attachment) => Boolean(attachment.file || (typeof attachment.url === 'string' && /^https?:\/\//i.test(attachment.url)))).length < 1) nextErrors.description = '发布到闲鱼前至少上传 1 张商品图片。';
    if (!values.priceYuan.trim() || !/^\d+(?:\.\d{1,2})?$/.test(values.priceYuan.trim())) nextErrors.priceYuan = '请填写有效售价。';
    if (values.postageMode === 'fixed' && (!values.postageYuan.trim() || !/^\d+(?:\.\d{1,2})?$/.test(values.postageYuan.trim()))) nextErrors.postageYuan = '选择一口价时必须填写合法邮费。';
    setErrors(nextErrors);
    return Object.keys(nextErrors).length === 0;
  }

  async function saveDraft(closeAfterSave: boolean) {
    if (!validate(false) || saving) return false;
    const ok = mode === 'create' ? await onCreate(draftInput()) : await onUpdate(product!.id, draftPatch(), product!.configVersion);
    if (ok && closeAfterSave) onClose();
    return ok;
  }

  async function confirmPublish(publishMode?: 'create') {
    setConfirmationOpen(false);
    setQueueState('publishing');
    const ok = await onPublish(values, mode === 'edit' ? product?.id : undefined, publishMode ? { publishMode } : undefined);
    if (ok) onClose();
    else setQueueState('draft');
  }

  async function optimizeDescriptionFromProvider() {
    setOptimizing(true);
    try {
      const result = await optimizeDescription({ title: values.title, description: values.description });
      setValues((previous) => {
        const next = { ...previous, description: result.description, title: result.title?.trim() || previous.title };
        next.categoryCode = inferProductCategory(next.title, next.description).code;
        return next;
      });
      if (errors.title) setErrors((previous) => ({ ...previous, title: undefined }));
    } finally {
      setOptimizing(false);
    }
  }

  return <div className="products-detail-backdrop product-publish-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}><aside className="products-detail-panel product-publish-drawer" role="dialog" aria-modal="true" aria-label={mode === 'create' ? '发布商品' : '编辑商品'}>
    <header className="product-publish-header"><div><p className="eyebrow">商品发布 / Draft</p><h2>{mode === 'create' ? '发布商品' : '编辑商品'}</h2><p>填写商品信息后，检查附件与物流并提交到当前闲鱼账号。</p></div><div className="product-publish-header-actions"><span className={`products-status products-status-${queueState === 'publishing' ? 'publishing' : linkedItemId ? 'published' : 'draft'}`}>{queueState === 'publishing' ? '发布队列中' : linkedItemId ? `已发布 · 闲鱼商品 ${linkedItemId}` : '草稿 · 未发布'}</span><button className="icon-button" type="button" aria-label="关闭发布商品" onClick={onClose} disabled={saving}>×</button></div></header>
    <div className="product-publish-body"><ProductFormStateBoundary error={error}><ProductPublishForm values={values} errors={errors} disabled={saving} optimizing={optimizing} officialPreview={officialPreview} previewState={previewState} onSpecOverrideChange={(property, option) => setValues((previous) => ({ ...previous, specOverrides: [...(previous.specOverrides ?? []).filter((item) => item.propertyId !== property.propertyId), { ...option, propertyId: property.propertyId, propertyName: property.propertyName }] }))} onChange={update} onAttachmentsChange={(attachments) => setValues((previous) => ({ ...previous, attachments }))} onOptimize={() => { void optimizeDescriptionFromProvider(); }} /></ProductFormStateBoundary></div>
    {linkedItemId && error?.code === 'EDIT_TARGET_MISSING' && <div className="product-publish-fallback" role="alert"><span>原闲鱼商品 {linkedItemId} 已不存在，无法在原商品上更新。如仍要售卖，可新建一个闲鱼商品（原商品的浏览、想要等记录不会带入）。</span><button className="btn warning" type="button" disabled={saving} onClick={() => void confirmPublish('create')}>改为新建发布</button></div>}
    <footer className="product-publish-footer"><div className="product-publish-footer-hint"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 4 6v5c0 5 3.4 8.7 8 10 4.6-1.3 8-5 8-10V6Z" /><path d="M12 8v4m0 3h.01" /></svg><span>{linkedItemId ? `该商品已关联闲鱼商品 ${linkedItemId}，发布会更新原商品（标题、价格、描述、图片），不会重复新建。` : '发布后会立即同步到闲鱼，建议先检查图片、价格、描述与物流模式。'}</span></div><div className="product-publish-footer-actions"><button className="btn ghost" type="button" onClick={() => void saveDraft(true)} disabled={saving}>{saving ? '保存中…' : '保存草稿'}</button><button className="btn primary" type="button" onClick={() => { if (validate(true)) setConfirmationOpen(true); }} disabled={saving}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>发布到闲鱼</button></div></footer>
    {confirmationOpen && <div className="product-publish-confirmation"><h3>{confirmation.title}</h3><p>{confirmation.body}</p><div className="product-publish-confirmation-actions"><button className="btn ghost" type="button" onClick={() => setConfirmationOpen(false)}>返回修改</button><button className="btn warning" type="button" onClick={() => void confirmPublish()}>{confirmation.confirm}</button></div></div>}
  </aside></div>;
}
