import Link from "next/link";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { apiFetchJson, ApiError } from "@/lib/api";
import type { CustomerOrderDetail, CustomerRefund } from "@/lib/types";
import RefundSection from "./refund-section";
import CancelItemButton from "./cancel-item-button";
import ConfirmDeliveryButton from "./confirm-delivery-button";

interface Props {
  params: Promise<{ orderNumber: string }>;
}

export const metadata: Metadata = { title: "Sipariş Detayı | Gülüm Şalım" };

// Sipariş genelindeki "pending" gerçekten ödeme bekliyor demektir (bkz.
// order.repository.ts markOrderPaid - ödeme başarılı olana kadar order.status
// "pending" kalır). Ama bir KALEMİN (order_items.vendorStatus) "pending"i
// tamamen farklı bir şey ifade eder: ödeme zaten tamamlanmış, sadece satıcı
// henüz hazırlamaya başlamamış. İkisi için AYNI etiket kullanmak ("Ödeme
// Bekleniyor" bir kalem satırında), ödemesi tamamlanmış bir siparişte bile
// yanlışlıkla "ödeme bekleniyor" gösterip müşteriyi yanıltıyordu - bkz.
// kullanıcı geri bildirimi: "ödeme bekleniyor diyor ama bi yandan da teslim
// edildi diyor".
const STATUS_LABEL: Record<string, string> = {
  pending: "Ödeme Bekleniyor",
  processing: "Hazırlanıyor",
  shipped: "Kargoya Verildi",
  delivered: "Teslim Edildi",
  cancelled: "İptal Edildi",
  refunded: "İade Edildi",
};

const ITEM_STATUS_LABEL: Record<string, string> = {
  pending: "Hazırlanmayı Bekliyor",
  processing: "Hazırlanıyor",
  shipped: "Kargoya Verildi",
  delivered: "Teslim Edildi",
  cancelled: "İptal Edildi",
  refunded: "İade Edildi",
};

async function getOrder(orderNumber: string): Promise<CustomerOrderDetail | null> {
  try {
    return await apiFetchJson<CustomerOrderDetail>(`/orders/${orderNumber}`);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}

function formatDay(iso: string): string {
  return new Date(iso).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul", day: "numeric", month: "long", year: "numeric" });
}

function formatDeadline(iso: string): string {
  return new Date(iso).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

async function getRefunds(): Promise<CustomerRefund[]> {
  try {
    return await apiFetchJson<CustomerRefund[]>("/refunds");
  } catch {
    return [];
  }
}

export default async function CustomerOrderDetailPage({ params }: Props) {
  const { orderNumber } = await params;
  const [order, refunds] = await Promise.all([getOrder(orderNumber), getRefunds()]);
  if (!order) notFound();

  const addr = order.shippingAddress as Record<string, unknown>;
  const addressLine = [addr?.fullName, addr?.addressLine, addr?.district, addr?.city, addr?.phone]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join(", ");

  const badge =
    order.paymentStatus === "refunded" ? {label:"Ödemeniz iade edildi",className:"status-refunded"} :
    order.paymentUnderReview ? {label:"Ödeme inceleniyor. Yeniden ödeme yapmayın.",className:"status-pending"} : order.paymentStatus === "failed"
      ? { label: "Ödeme Başarısız", className: "status-failed" }
      : { label: STATUS_LABEL[order.status] ?? order.status, className: `status-${order.status}` };

  return (
    <div className="form-card">
      <Link href="/hesabim/siparisler" className="order-detail-back">
        <i className="fas fa-arrow-left" /> Siparişlerim
      </Link>

      <div className="order-card-header order-detail-header-card">
        <div className="order-card-header-left">
          <span className="order-number">Sipariş #{order.orderNumber}</span>
          <span className="order-date">
            {/* bkz. satın alma denetimi PF-8: sunucu UTC'de render ediyor. */}
            {new Date(order.createdAt).toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Istanbul" })}
          </span>
        </div>
        <span className={`status-badge ${badge.className}`}>{badge.label}</span>
      </div>

      <div className="order-info-block">
        <i className="fas fa-location-dot" />
        <div>
          <strong>Teslimat Adresi</strong>
          <div>{addressLine || "—"}</div>
        </div>
      </div>

      {order.orderNote && (
        <div className="order-info-block">
          <i className="fas fa-note-sticky" />
          <div>
            <strong>Sipariş Notu</strong>
            <div>{order.orderNote}</div>
          </div>
        </div>
      )}

      {/* bkz. satın alma denetimi PF-8: onaylanan sözleşmenin alıcı kopyası. */}
      {order.paymentStatus !== "pending" && order.paymentStatus !== "failed" && (
        <p className="order-detail-contract-link">
          <Link href={`/hesabim/siparisler/${encodeURIComponent(order.orderNumber)}/sozlesme`}>
            <i className="fas fa-file-contract" /> Sözleşmeyi görüntüle
          </Link>
        </p>
      )}

      <h4 className="order-detail-section-title">Ürünler</h4>
      <div>
        {order.items.map((item) => (
          <div className="order-item-row" key={item.id}>
            {item.productImage ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img className="order-item-image" src={item.productImage} alt="" />
            ) : (
              <div className="order-item-image-placeholder">
                <i className="fas fa-shirt" />
              </div>
            )}
            <div className="order-item-info">
              <Link href={`/urun/${item.productSlug}`} className="order-item-name">
                {item.productNameSnapshot}
              </Link>
              <div className="order-item-meta">
                {/* bkz. satın alma denetimi PF-12: seçilen beden/renk. */}
                {item.vendorStoreName} · {item.variantLabel ? `${item.variantLabel} · ` : ""}
                {item.quantity} {(item.packageUnits ?? 1) > 1 ? `paket · ${item.quantity * item.packageUnits!} parça` : "adet"} ·{" "}
                <span className={`status-badge status-badge-sm status-${item.vendorStatus}`}>
                  {ITEM_STATUS_LABEL[item.vendorStatus] ?? item.vendorStatus}
                </span>
              </div>
              {item.trackingNumber && (
                <div className="order-item-tracking" id={`kargo-${item.id}`}>
                  <i className="fas fa-truck" /> {item.trackingCarrier} — {item.trackingNumber}
                </div>
              )}
              {item.customerCancellable && (
                <CancelItemButton orderNumber={order.orderNumber} orderItemId={item.id} productName={item.productNameSnapshot} />
              )}
              {/* Owner kararı (2026-12-15): teslimi satıcı işaretlemez. PTT
                  gönderisi PTT teslim kaydıyla, diğer kargolar müşteri onayıyla
                  ya da otomatik teslim tarihinde teslim edildi olur. */}
              {item.vendorStatus === "shipped" && item.deliveryMode === "ptt" && (
                <div className="order-item-tracking">
                  PTT Kargo teslim ettiğinde ürün otomatik olarak teslim edildi işaretlenir.
                </div>
              )}
              {item.vendorStatus === "shipped" && item.deliveryMode !== "ptt" && (
                <div className="order-item-tracking">
                  Ürün elinize ulaştıysa &quot;Teslim Aldım&quot; ile onaylayın.
                  {item.autoDeliveryAt
                    ? ` Onaylamazsanız ${formatDay(item.autoDeliveryAt)} tarihinde otomatik olarak teslim edildi sayılır.`
                    : " Onaylamazsanız kargoya verilişten 10 gün sonra otomatik olarak teslim edildi sayılır."}
                </div>
              )}
              {item.deliveryConfirmable && (
                <ConfirmDeliveryButton orderNumber={order.orderNumber} orderItemId={item.id} productName={item.productNameSnapshot} />
              )}
            </div>
            <div className="order-item-price">{Number(item.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</div>
          </div>
        ))}
      </div>

      {order.items.some((item) => item.vendorStatus === "delivered") && (
        <div className="order-detail-refunds">
          <h4 className="order-detail-section-title">İade İşlemleri</h4>
          <div className="order-detail-refunds-list">
            {order.items
              .filter((item) => item.vendorStatus === "delivered")
              .map((item) => {
                const existingRefund = refunds.find((r) => r.orderItemId === item.id) ?? null;
                // bkz. PF-10: süre dolduysa / kategori cayma hakkı tanımıyorsa yeni talep açılamaz.
                const withdrawal = item.withdrawal;
                const canRequest = existingRefund !== null || !withdrawal || withdrawal.eligible;
                return (
                  <div key={item.id}>
                    <p className="order-detail-refund-item-name">{item.productNameSnapshot}</p>
                    {withdrawal?.eligible && withdrawal.deadline && !existingRefund && (
                      <p className="order-detail-refund-deadline">
                        İade talebi için son gün: {formatDeadline(withdrawal.deadline)}
                      </p>
                    )}
                    {canRequest ? (
                      <RefundSection orderItemId={item.id} initialRefund={existingRefund} />
                    ) : (
                      <p className="order-detail-refund-deadline">
                        {withdrawal?.reason === "exempt_category"
                          ? "Bu ürün kategorisinde sağlık ve hijyen gerekçesiyle cayma (iade) hakkı bulunmamaktadır."
                          : "Teslimattan itibaren 14 günlük cayma (iade) süresi doldu."}
                      </p>
                    )}
                  </div>
                );
              })}
          </div>
        </div>
      )}

      <div className="order-detail-summary">
        <div className="order-summary-row">
          <span>Ara Toplam</span>
          <span>{Number(order.subtotal).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
        </div>
        {/* bkz. satın alma denetimi PF-6: indirim satırı olmadan toplam tutmuyordu. */}
        {Number(order.discountAmount) > 0 && (
          <div className="order-summary-row">
            <span>{order.discountLabel ?? "İndirim"}</span>
            <span>-{Number(order.discountAmount).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
          </div>
        )}
        <div className="order-summary-row">
          <span>Kargo</span>
          <span>
            {Number(order.shippingFee) === 0 ? "Ücretsiz" : `${Number(order.shippingFee).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`}
          </span>
        </div>
        <div className="order-summary-row total">
          <span>Toplam</span>
          <span>{Number(order.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
        </div>
      </div>
    </div>
  );
}
