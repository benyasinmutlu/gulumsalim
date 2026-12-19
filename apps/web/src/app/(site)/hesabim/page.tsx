import Link from "next/link";
import type { Metadata } from "next";
import { apiFetchJson } from "@/lib/api";
import type { CustomerOrderDetail, CustomerOrderListItem } from "@/lib/types";

export const metadata: Metadata = { title: "Hesap Merkezi | Gülüm Şalım" };

const statusLabels: Record<CustomerOrderListItem["status"], string> = {
  pending: "Ödeme Bekleniyor", processing: "Hazırlanıyor", shipped: "Kargoya Verildi",
  delivered: "Teslim Edildi", cancelled: "İptal Edildi", refunded: "İade Edildi",
};

const quickLinks = [
  { href:"/hesabim/koleksiyonlarim", label:"Koleksiyonlarım", icon:"fa-layer-group" },
  { href: "/hesabim/adresler", label: "Adreslerim", icon: "fa-location-dot" },
  { href: "/hesabim/favoriler", label: "Favorilerim", icon: "fa-heart" },
  { href: "/hesabim/magazalarim", label: "Takip Ettiğim Mağazalar", icon: "fa-store" },
];

const utilityLinks = [
  {href:"/sepet",label:"Sepetim",icon:"fa-bag-shopping"},
  { href: "/hesabim/kuponlarim", label: "Kuponlarım", icon: "fa-ticket" },
  { href: "/kampanyalar", label: "Kampanyalar", icon: "fa-tag" },
  { href: "/hesabim/degerlendirmelerim", label: "Değerlendirmelerim", icon: "fa-star" },
  { href: "/yardim", label: "Yardım ve Destek", icon: "fa-circle-question" },
  { href: "/hesabim/ayarlar", label: "Hesap Ayarları", icon: "fa-gear" },
  { href: "/hesabim/satici-ol", label: "Satıcı Ol", icon: "fa-tags" },
];

function Shortcut({ href, label, icon, unread }: { href: string; label: string; icon: string; unread?: number }) {
  return (
    <Link href={href} className="account-center-link" aria-label={unread ? `${label}, ${unread} okunmamış mesaj` : undefined}>
      <i className={`fas ${icon}`} aria-hidden="true" />
      <span>{label}</span>
      {!!unread && <span className="account-unread" aria-hidden="true">{unread}</span>}
      <i className="fas fa-chevron-right" aria-hidden="true" />
    </Link>
  );
}

export default async function AccountPage() {
  const [orders, conversations] = await Promise.allSettled([
    apiFetchJson<CustomerOrderListItem[]>("/orders"),
    apiFetchJson<{ unreadCount: number }[]>("/my/vendor-messages"),
  ]);
  const latest = orders.status === "fulfilled" ? orders.value[0] : undefined;
  const unread = conversations.status === "fulfilled"
    ? conversations.value.reduce((sum, row) => sum + Number(row.unreadCount), 0) : undefined;
  const detailPath = latest ? `/hesabim/siparisler/${encodeURIComponent(latest.orderNumber)}` : undefined;
  const detail = latest && ["processing", "shipped", "delivered"].includes(latest.status)
    ? await apiFetchJson<CustomerOrderDetail>(`/orders/${encodeURIComponent(latest.orderNumber)}`).catch(() => null) : null;
  const shipment = detail?.items.find((item) => item.trackingNumber);

  return (
    <div className="account-center">
      <section className="account-center-panel" aria-labelledby="account-orders-heading">
        <div className="account-center-heading">
          <h2 id="account-orders-heading">Siparişlerim</h2>
          <Link href="/hesabim/siparisler">Tüm siparişler</Link>
        </div>
        {latest ? (
          <div className="account-order-summary">
            <div className="account-order-meta">
              <strong>#{latest.orderNumber}</strong>
              <time dateTime={latest.createdAt}>{new Intl.DateTimeFormat("tr-TR", { dateStyle: "medium" }).format(new Date(latest.createdAt))}</time>
            </div>
            <span className="account-order-status">{latest.paymentStatus==="refunded"?"Ödemeniz iade edildi":latest.paymentUnderReview?"Ödeme inceleniyor":latest.paymentStatus === "failed" ? "Ödeme Başarısız" : statusLabels[latest.status]}</span>
            <div className="account-order-actions">
              <Link className="btn btn-primary btn-sm" href={detailPath!}>Sipariş Detayı</Link>
              {shipment && <Link className="btn btn-secondary btn-sm" href={`${detailPath}#kargo-${shipment.id}`}>Kargo Takibi</Link>}
            </div>
          </div>
        ) : orders.status === "rejected" ? (
          <p className="account-order-empty" role="alert">Sipariş bilgileri yüklenemedi. Sayfayı yenileyip tekrar deneyin.</p>
        ) : (
          <div className="account-order-empty">
            <p>Henüz siparişiniz yok.</p>
            <Link className="btn btn-secondary btn-sm" href="/urunler">Alışverişe Başla</Link>
          </div>
        )}
      </section>
      <section className="account-center-panel" aria-labelledby="account-quick-heading">
        <div className="account-center-heading"><h2 id="account-quick-heading">Sık Kullanılanlar</h2></div>
        <Shortcut href="/hesabim/mesajlarim" label="Mesajlarım" icon="fa-envelope" unread={unread} />
        {conversations.status === "rejected" && <p className="account-order-empty" role="alert">Mesaj bilgileri yüklenemedi.</p>}
        {quickLinks.map((link) => <Shortcut key={link.href} {...link} />)}
      </section>
      <section className="account-center-panel" aria-labelledby="account-support-heading">
        <div className="account-center-heading"><h2 id="account-support-heading">Ayarlar ve Destek</h2></div>
        {utilityLinks.map((link) => <Shortcut key={link.href} {...link} />)}
      </section>
    </div>
  );
}
