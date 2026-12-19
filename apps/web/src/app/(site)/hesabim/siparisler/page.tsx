import Link from "next/link";
import type { Metadata } from "next";
import { apiFetchJson } from "@/lib/api";
import type { CustomerOrderListItem, PendingReviewItem } from "@/lib/types";
import PendingReviewsPrompt from "./pending-reviews-prompt";
import AccountPageHeader from "@/components/account-page-header";

export const metadata: Metadata = { title: "Siparişlerim | Gülüm Şalım" };

async function getOrders(): Promise<CustomerOrderListItem[] | null> {
  try {
    return await apiFetchJson<CustomerOrderListItem[]>("/orders");
  } catch {
    return null;
  }
}

// bkz. kullanıcı isteği: "müşterinin aldığı ürünlere yıldız ve yorum
// yapmaya itelim" - teslim alınmış ama henüz değerlendirilmemiş ürünler.
async function getPendingReviews(): Promise<PendingReviewItem[]> {
  try {
    return await apiFetchJson<PendingReviewItem[]>("/my/pending-reviews");
  } catch {
    return [];
  }
}

const STATUS_LABEL: Record<CustomerOrderListItem["status"], string> = {
  pending: "Ödeme Bekleniyor",
  processing: "Hazırlanıyor",
  shipped: "Kargoya Verildi",
  delivered: "Teslim Edildi",
  cancelled: "İptal Edildi",
  refunded: "İade Edildi",
};

// Ödeme başarısız olduğunda order.status hâlâ "pending" kalır (bkz.
// order.repository.ts markOrderPaymentFailed) - bu da müşteriye yanıltıcı
// biçimde "Ödeme Bekleniyor" gösterirdi. paymentStatus === "failed" burada
// ayrı ve doğru bir etiketle işaretlenir.
function statusBadge(order: CustomerOrderListItem) {
  if (order.paymentStatus === "refunded") return {label:"Ödemeniz iade edildi",className:"status-refunded"};
  if (order.paymentUnderReview) return {label:"Ödeme inceleniyor",className:"status-pending"};
  if (order.paymentStatus === "failed") {
    return { label: "Ödeme Başarısız", className: "status-failed" };
  }
  return { label: STATUS_LABEL[order.status], className: `status-${order.status}` };
}

export default async function CustomerOrdersPage({searchParams}:{searchParams:Promise<{durum?:string}>}) {
  const [all, pendingReviews] = await Promise.all([getOrders(), getPendingReviews()]);

  if (!all) return <section role="alert"><h1>Siparişlerim</h1><p>Siparişleriniz yüklenemedi.</p><Link href="/hesabim/siparisler?yenile=1">Tekrar dene</Link></section>;
  const {durum}=await searchParams;
  const filters=[["","Tümü"],...Object.entries(STATUS_LABEL),["review","Ödeme inceleniyor"],["failed","Ödeme başarısız"]] as const;
  const active=filters.find(([key])=>key===durum)?.[0]??"";
  const orders=active?all.filter(row=>(row.paymentStatus==="refunded"?"refunded":row.paymentUnderReview?"review":row.paymentStatus==="failed"?"failed":row.status)===active):all;
  return (
    <>
      <PendingReviewsPrompt items={pendingReviews} />
      <AccountPageHeader
        icon="fa-box"
        title="Siparişlerim"
        subtitle={orders.length > 0 ? `${orders.length} sipariş` : "Sipariş geçmişiniz"}
      />

      <nav className="order-tabs" aria-label="Sipariş durumu">
        {filters.map(([key,label])=><Link key={key} href={"/hesabim/siparisler"+(key?"?durum="+key:"")}
          aria-current={active===key?"page":undefined}>{label}</Link>)}
      </nav>
      {orders.length===0 && active ? <p role="status">Bu durumda siparişiniz yok.</p> : orders.length === 0 ? (
        <div className="form-card account-empty-state">
          <i className="fas fa-box-open" />
          <p>Henüz hiç siparişiniz yok.</p>
          <Link href="/urunler" className="btn btn-primary btn-sm">
            Alışverişe Başla
          </Link>
        </div>
      ) : (
        orders.map((order) => {
          const badge = statusBadge(order);
          const extraCount = order.previewImages.length < order.itemCount ? order.itemCount - order.previewImages.length : 0;
          return (
            <div className="order-card" key={order.id}>
              <div className="order-card-header">
                <div className="order-card-header-left">
                  <span className="order-number">#{order.orderNumber}</span>
                  <span className="order-date">
                    {/* bkz. satın alma denetimi PF-8 */}
                    {new Date(order.createdAt).toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Istanbul" })}
                  </span>
                </div>
                <span className={`status-badge ${badge.className}`}>{badge.label}</span>
              </div>
              <div className="order-card-body">
                <div className="order-preview-images">
                  {order.previewImages.map((img, i) => (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img key={i} src={img} alt="" />
                  ))}
                  {extraCount > 0 && <div className="order-preview-more">+{extraCount}</div>}
                </div>
                <div className="order-card-info">{order.itemCount} ürün</div>
              </div>
              <div className="order-card-footer">
                <span className="order-total">{Number(order.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</span>
                <Link href={`/hesabim/siparisler/${order.orderNumber}`} className="btn btn-sec btn-sm">
                  Detayları Gör <i className="fas fa-arrow-right icon-sm" />
                </Link>
              </div>
            </div>
          );
        })
      )}
    </>
  );
}
