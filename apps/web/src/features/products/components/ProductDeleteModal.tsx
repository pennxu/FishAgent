import type { ProductVM } from '../types';

export function ProductDeleteModal({ product, submitting = false, error, onClose, onConfirm }: {
  product: ProductVM;
  submitting?: boolean;
  error?: string | null;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return <div className="coupons-modal-backdrop product-delete-modal-backdrop" role="presentation" onMouseDown={(event) => { if (!submitting && event.target === event.currentTarget) onClose(); }}>
    <section className="coupons-modal card product-delete-modal" role="dialog" aria-modal="true" aria-labelledby="product-delete-title" aria-describedby="product-delete-description" data-testid="product-delete-confirm-modal">
      <header className="coupons-modal-header">
        <div><p className="eyebrow">Product Action</p><h2 id="product-delete-title">删除商品</h2><p id="product-delete-description">请确认是否从本系统删除这个商品。</p></div>
        <button className="icon-button" type="button" aria-label="关闭删除商品弹窗" onClick={onClose} disabled={submitting}>×</button>
      </header>
      <div className="coupon-delete-content">
        <div className="coupon-delete-warning" role="note">
          <div className="coupon-delete-warning-icon" aria-hidden="true">!</div>
          <div><strong>商品的本地资料将一并删除</strong><p>将删除商品的草稿内容、知识库、自动化规则和卡券关联，且无法恢复。闲鱼平台上的原始商品不受影响；历史订单与审计记录仍会保留。</p></div>
        </div>
        <div className="coupon-delete-summary">
          <strong>待删除商品</strong>
          <ul><li><span>{product.title}</span>{product.externalProductRef && <small>闲鱼编号 {product.externalProductRef}</small>}</li></ul>
        </div>
        {error && <div className="coupon-delete-error" role="alert">{error}</div>}
      </div>
      <footer className="coupons-modal-footer">
        <button className="btn ghost" type="button" data-testid="product-delete-cancel" onClick={onClose} disabled={submitting}>取消</button>
        <button className="btn danger" type="button" data-testid="product-delete-confirm" onClick={onConfirm} disabled={submitting}>{submitting ? '删除中…' : '确认删除'}</button>
      </footer>
    </section>
  </div>;
}
