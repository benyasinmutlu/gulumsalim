import ContinueListing from "./continue-listing";
import Link from "next/link";
import { apiFetchJson } from "@/lib/api";
import type { VendorDashboardData, VendorOrderCounts, VendorProfile, VendorProductPage } from "@/lib/types";
import { OrderStatusPieChart, SalesLineChart } from "@/components/dashboard-charts";
import PeriodChangeBadge from "@/components/period-change-badge";

function tl(value: string) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 }) + " ₺";
}

const STATUS_LABEL: Record<string, string> = {
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim Edildi",
  cancelled: "İptal",
  // bkz. mağaza UI denetimi VU-17: admin para iadesi kalemi "refunded" yapar;
  // panelde İngilizce "refunded" görünüyordu.
  refunded: "İade Edildi",
};

const EMPTY: VendorDashboardData = {
  stats: { todaySales: "0", monthSales: "0", totalOrders: 0, pendingOrders: 0, productCount: 0, avgRating: null, reviewCount: 0, lowStockCount: 0, followerCount: 0, storeViewCount: 0 },
  recentOrders: [],
  salesTimeSeries: [],
  orderStatusBreakdown: [],
  periodComparison: { revenueChangePercent: null, orderCountChangePercent: null },
};

async function getDashboard(): Promise<VendorDashboardData | null> {
  try {
    return await apiFetchJson<VendorDashboardData>("/vendor/dashboard");
  } catch {
    return null;
  }
}

// vendor/index.php'nin karşılığı - önceki halde bu sayfa yanlışlıkla
// Finans sayfasının cüzdan kartlarını tekrarlıyordu (bkz. re-audit
// bulgusu), gerçek "Genel Bakış" içeriği (satış/sipariş/ürün/puan
// istatistikleri, düşük stok uyarısı, hızlı erişim, son siparişler)
// hiç yoktu.
export default async function VendorDashboardPage() {
  const [dashboard, profile, products, unread, orderCounts] = await Promise.all([
    getDashboard(),
    apiFetchJson<VendorProfile>("/vendor/auth/me").catch(() => null),
    // bkz. satıcı paneli denetimi I4: tüm ürünleri indirmek yerine yalnız en
    // son güncellenen taslak + taslak sayısı.
    apiFetchJson<VendorProductPage>("/vendor/products?status=draft&sort=updated&page=1&pageSize=1").catch(() => null),
    apiFetchJson<{ messages: number }>("/vendor/unread-summary").catch(() => null),
    // Gönderim bekleyen (beklemede + hazırlanıyor) ve iade talebi sayıları.
    apiFetchJson<VendorOrderCounts>("/vendor/orders/summary").catch(() => null),
  ]);

  const { stats, recentOrders, salesTimeSeries, orderStatusBreakdown, periodComparison } = dashboard ?? EMPTY;
  const latestDraftId = products?.items[0]?.id;
  const draftCount = products?.total;
  const individual = profile?.vendorType === "individual";

  // bkz. kullanıcı isteği: "vergi/tckn no'su email'i telefon no'su adresi
  // olmayan satıcılar satış yapamaz" - bu kısıt sadece YENİ onaylarda
  // uygulanıyor (bkz. admin-vendors.service.ts), bu kısıttan önce zaten
  // "active" olan satıcılar geriye dönük durdurulmuyor; onun yerine burada
  // profillerini tamamlamaları için nazik bir uyarı gösteriliyor.
  const missingFields: string[] = [];
  if (profile) {
    if (!profile.taxId) missingFields.push("Vergi No / TCKN");
    if (!profile.phone) missingFields.push("Telefon");
    if (!profile.legalAddress) missingFields.push("Adres");
  }

  return (
    <div>
      <section className="card vendor-work" aria-labelledby="vendor-work-heading">
        <div className="ch"><h2 id="vendor-work-heading">{individual ? "İlanlarım" : "Yapılacak İşler"}</h2></div>
        <div className="card-body">
          <div className="vendor-work-actions">
            <Link href="/satici/panel/urunler/yeni" className="btn btn-pr">{individual ? "Ürün Sat" : "Ürün ekle"}</Link>
            {individual && profile && <ContinueListing vendorId={profile.id} draftId={latestDraftId} />}
          </div>
          <div className="vendor-work-links">
            {/* Beklemede + hazırlanıyor (eskiden yalnız "hazırlanıyor" süzülüyordu). */}
            <Link href="/satici/panel/siparisler?status=open">Gönderim bekleyen siparişler{orderCounts ? ` · ${orderCounts.open}` : ""}</Link>
            {orderCounts && orderCounts.refundRequests > 0 && (
              <Link href="/satici/panel/siparisler?status=refund_requests">İade talepleri · {orderCounts.refundRequests} yanıt bekliyor</Link>
            )}
            <Link href="/satici/panel/mesajlar">Mesajlar{unread && unread.messages > 0 ? ` · ${unread.messages} okunmamış` : ""}</Link>
            {individual && <>
              <Link href="/satici/panel/urunler?status=active">Yayındaki ürünlerim</Link>
              <Link href="/satici/panel/siparisler?status=delivered">Teslim edilenler</Link>
              <Link href="/satici/panel/finans">Kazançlarım</Link>
              <Link href="/satici/panel/bildirimler">Bildirimler</Link>
              <Link href="/yardim">Yardım ve destek</Link>
            </>}
            {!individual && <Link href="/satici/panel/urunler?stock=low">Azalan stok{dashboard ? ` · ${stats.lowStockCount}` : ""}</Link>}
            <Link href="/satici/panel/urunler?status=draft">Taslaklar{draftCount !== undefined ? ` · ${draftCount}` : ""}</Link>
          </div>
          {(!dashboard || !products || !unread) && <p role="alert">Bazı panel bilgileri yüklenemedi. Sayfayı yenileyip tekrar deneyin.</p>}
        </div>
      </section>
      {individual && <section className="card" id="satis-kosullari">
        <div className="ch"><h2>Satışa başlama şartları</h2></div>
        <div className="card-body">
          <p>İlanını göndermek için ürün fotoğrafı, kategori, durum, fiyat ve satılabilir stok gerekir. Kusurlu ürünlerde kusurun fotoğrafını da ekle.</p>
          <Link href="/satici/panel/urunler/yeni">İlanı hazırla</Link>
          <p>Ödeme bilgilerini <Link href="/satici/panel/finans">Kazançlarım</Link> bölümünden kontrol edebilirsin.</p>
        </div>
      </section>}
      {missingFields.length > 0 && (
        <div className="ga-alert" style={{ marginBottom: 20 }}>
          <i className="fas fa-triangle-exclamation" /> Mağaza profilinizde eksik bilgiler var: <strong>{missingFields.join(", ")}</strong>.

          <Link href="/satici/panel/ayarlar" style={{ textDecoration: "underline" }}>
            Ayarları aç
          </Link>
          .
        </div>
      )}
      <div className="stats-grid">
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-calendar-day" /> Bugünkü Satış</div>
          <div className="sc-val" style={{ color: "var(--pr)" }}>{tl(stats.todaySales)}</div>
          <div className="sc-sub">Bugün ödemesi tamamlanan</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-calendar-alt" /> Aylık Satış</div>
          <div className="sc-val">{tl(stats.monthSales)}</div>
          <div className="sc-sub" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            Bu ay ödemesi tamamlanan
            {periodComparison.revenueChangePercent !== null && (
              <>· son 30 gün <PeriodChangeBadge value={periodComparison.revenueChangePercent} /></>
            )}
          </div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-shopping-bag" /> Toplam Sipariş</div>
          <div className="sc-val">{stats.totalOrders}</div>
          <div className="sc-sub" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            Tüm zamanlar
            {periodComparison.orderCountChangePercent !== null && (
              <>· son 30 gün <PeriodChangeBadge value={periodComparison.orderCountChangePercent} /></>
            )}
          </div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-clock" /> Bekleyen Sipariş</div>
          <div className="sc-val" style={{ color: stats.pendingOrders > 0 ? "var(--wa)" : undefined }}>{stats.pendingOrders}</div>
          <div className="sc-sub">Hazırlanmayı bekliyor</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-tshirt" /> Aktif Ürün</div>
          <div className="sc-val">{stats.productCount}</div>
          <div className="sc-sub">Yayında</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-star" /> Ortalama Puan</div>
          <div className="sc-val">{stats.avgRating !== null ? `★ ${stats.avgRating.toFixed(1)}` : "—"}</div>
          <div className="sc-sub">{stats.reviewCount} değerlendirme</div>
        </div>
        {/* bkz. kullanıcı isteği (2026-08-02): "bireysel satıcı panelinde
            arayüz daha basit olsun" - bireysel satıcının ürünü tek parça
            (stok hep 1, satılınca otomatik kalkar, bkz. kullanıcı isteği
            2026-08-03), yani "az kaldı" diye bir ara durum yok, ikili: ya
            var ya satıldı. Bu yüzden "Düşük Stok" kartı onlar için anlamsız.
            İşletme satıcıda değişiklik yok. */}
        {profile?.vendorType !== "individual" && (
          <div className="stat-card">
            <div className="sc-label"><i className="fas fa-box" /> Düşük Stok</div>
            <div className="sc-val" style={{ color: stats.lowStockCount > 0 ? "var(--er)" : undefined }}>{stats.lowStockCount}</div>
            <div className="sc-sub">Ürün az kaldı</div>
          </div>
        )}
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-eye" /> Mağaza Ziyaretçisi</div>
          <div className="sc-val">{stats.storeViewCount}</div>
          <div className="sc-sub">Toplam görüntülenme</div>
        </div>
      </div>

      {profile?.vendorType !== "individual" && stats.lowStockCount > 0 && (
        <div className="alert alert-wa">
          <i className="fas fa-triangle-exclamation" /> <strong>{stats.lowStockCount}</strong> ürününüzün stoğu azalıyor.{" "}
          <Link href="/satici/panel/urunler" style={{ textDecoration: "underline" }}>Ürünlerimi Gör</Link>
        </div>
      )}

      <div className="row4" style={{ marginBottom: 20 }}>
        <Link href="/satici/panel/urunler/yeni" className="btn btn-pr">
          <i className="fas fa-plus-circle" /> Yeni Ürün
        </Link>
        <Link href="/satici/panel/siparisler" className="btn btn-sec">
          <i className="fas fa-shopping-bag" /> Siparişler
        </Link>
        <Link href="/satici/panel/magaza" className="btn btn-sec">
          <i className="fas fa-store" /> Mağazam
        </Link>
        <Link href="/satici/panel/finans" className="btn btn-sec">
          <i className="fas fa-wallet" /> Finans
        </Link>
      </div>

      {/* Sütunlar satici.css .dash-chart-row'da: satır içi gridTemplateColumns
          telefondaki tek sütun kuralını eziyordu (grafikler taşıyordu). */}
      <div className="row2 dash-chart-row">
        <div className="card" style={{ minWidth: 0 }}>
          <div className="ch">
            <h3><i className="fas fa-chart-line" /> Son 30 Gün Satış</h3>
          </div>
          <div className="card-body">
            <SalesLineChart data={salesTimeSeries} />
          </div>
        </div>
        <div className="card" style={{ minWidth: 0 }}>
          <div className="ch">
            <h3><i className="fas fa-chart-pie" /> Sipariş Durumu Dağılımı</h3>
          </div>
          <div className="card-body">
            <OrderStatusPieChart data={orderStatusBreakdown} statusLabels={STATUS_LABEL} />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Son Siparişler</h3>
        </div>
        {recentOrders.length === 0 ? (
          <div className="empty">
            <i className="fas fa-shopping-bag" />
            <p>Henüz ödemesi tamamlanmış bir sipariş yok.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="panel-records">
              <thead>
                <tr>
                  <th>Sipariş No</th>
                  <th>Müşteri</th>
                  <th>Ürün</th>
                  <th>Tutar</th>
                  <th>Durum</th>
                  <th>Tarih</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((o) => (
                  <tr key={o.id}>
                    <td data-label="Sipariş No">{o.orderNumber}</td>
                    <td data-label="Müşteri">{o.customerName}</td>
                    <td data-label="Ürün">{o.productNameSnapshot}</td>
                    <td data-label="Tutar">{tl(o.total)}</td>
                    <td data-label="Durum">{STATUS_LABEL[o.vendorStatus] ?? o.vendorStatus}</td>
                    <td data-label="Tarih" style={{ fontSize: "0.85rem" }}>{new Date(o.createdAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
