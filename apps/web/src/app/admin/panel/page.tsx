import Link from "next/link";
import { apiFetchJson } from "@/lib/api";
import type { AdminDashboardData, AdminProfile } from "@/lib/types";
import { OrderStatusPieChart, SalesLineChart } from "@/components/dashboard-charts";
import PeriodChangeBadge from "@/components/period-change-badge";
import LiveAnalyticsPanel from "@/components/live-analytics-panel";

const STATUS_LABEL: Record<string, string> = {
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim Edildi",
  cancelled: "İptal",
  refunded: "İade Edildi",
};

const STATUS_CLASS: Record<string, string> = {
  pending: "pending",
  processing: "processing",
  shipped: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
  refunded: "inactive",
};

function formatPrice(value: string) {
  return `${Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`;
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric" });
}

// gulumsalim.com'daki admin/index.php gösterge panelinin birebir karşılığı:
// istatistik kartları, bekleyen sipariş/düşük stok uyarıları, hızlı erişim
// kartları, son siparişler, düşük stok ve en çok görüntülenen ürünler.
export default async function AdminPanelIndexPage() {
  const [admin, dashboard] = await Promise.all([
    apiFetchJson<AdminProfile>("/admin/auth/me"),
    apiFetchJson<AdminDashboardData>("/admin/dashboard"),
  ]);
  const { stats, recentOrders, lowStockProducts, mostViewedProducts, salesTimeSeries, orderStatusBreakdown, periodComparison } = dashboard;

  return (
    <>
      <h2 style={{ marginBottom: 24, fontSize: 20, fontWeight: 600 }}>Hoş geldin, {admin.fullName} 👋</h2>

      <LiveAnalyticsPanel />

      <nav className="work-links" aria-label="Günlük işlemler">
        {[
          ["siparisler","box","Siparişler","Hazırlık ve gönderimleri izle"],
          ["muhasebe","receipt","Mutabakat","İnceleme bekleyen işlemleri kontrol et"],
          ["iadeler","rotate-left","İadeler","Talepleri ve geri ödemeleri incele"],
          ["saticilar","store","Satıcılar","Başvuruları ve mağazaları yönet"],
          ["anasayfa-bolumleri","layer-group","Vitrin","Raf ve kategori sırasını düzenle"],
          ["entegrasyonlar","plug","Entegrasyonlar","Bağlantı durumlarını incele"],
        ].map(([path,icon,name,note])=><Link key={path} href={"/admin/panel/"+path}>
          <i className={"fas fa-"+icon} aria-hidden="true"/> <strong>{name}</strong><small>{note}</small></Link>)}
      </nav>
      <div className="admin-fin-stats">
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "var(--admin-primary-light)", color: "var(--admin-primary)" }}>
            <i className="fas fa-lira-sign" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{formatPrice(stats.totalRevenue)}</div>
            <div className="lbl">
              Toplam Gelir
              {periodComparison.revenueChangePercent !== null && (
                <span style={{ marginLeft: 8 }}><PeriodChangeBadge value={periodComparison.revenueChangePercent} /></span>
              )}
            </div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "var(--admin-accent-light)", color: "var(--admin-accent)" }}>
            <i className="fas fa-shopping-bag" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.totalOrders}</div>
            <div className="lbl">
              Toplam Sipariş
              {periodComparison.orderCountChangePercent !== null && (
                <span style={{ marginLeft: 8 }}><PeriodChangeBadge value={periodComparison.orderCountChangePercent} /></span>
              )}
            </div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "rgba(0,214,143,.12)", color: "var(--admin-success)" }}>
            <i className="fas fa-tshirt" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.totalActiveProducts}</div>
            <div className="lbl">Aktif Ürün</div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "rgba(0,180,216,.12)", color: "var(--admin-info)" }}>
            <i className="fas fa-users" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.totalCustomers}</div>
            <div className="lbl">Müşteri</div>
          </div>
        </div>
      </div>

      {stats.pendingOrders > 0 && (
        <div className="admin-card">
          <div className="admin-card-body" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span>
              <i className="fas fa-exclamation-circle" style={{ color: "var(--admin-warning)", marginRight: 8 }} />
              <strong>{stats.pendingOrders}</strong> sipariş onayınızı bekliyor.
            </span>
            <Link href="/admin/panel/siparisler" className="admin-btn">
              Siparişleri Gör
            </Link>
          </div>
        </div>
      )}

      {stats.lowStockCount > 0 && (
        <div className="admin-card">
          <div className="admin-card-body" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span>
              <i className="fas fa-exclamation-triangle" style={{ color: "var(--admin-error)", marginRight: 8 }} />
              <strong>{stats.lowStockCount}</strong> ürünün stoğu azalıyor.
            </span>
            <Link href="/admin/panel/urunler" className="admin-btn">
              Ürünleri Gör
            </Link>
          </div>
        </div>
      )}

      <div className="quick-actions" style={{ marginBottom: 24 }}>
        <Link href="/admin/panel/saticilar" className="admin-btn">
          <i className="fas fa-store" /> Satıcılar
        </Link>
        <Link href="/admin/panel/slider" className="admin-btn">
          <i className="fas fa-images" /> Slider Yönet
        </Link>
        <Link href="/admin/panel/siparisler" className="admin-btn">
          <i className="fas fa-shopping-bag" /> Siparişler
        </Link>
        <Link href="/admin/panel/ayarlar" className="admin-btn">
          <i className="fas fa-cog" /> Ayarlar
        </Link>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr", gap: 20, marginBottom: 24 }}>
        <div className="admin-card" style={{ minWidth: 0 }}>
          <div className="admin-card-header">
            <h2><i className="fas fa-chart-line" /> Son 30 Gün Satış (Site Geneli)</h2>
          </div>
          <div className="admin-card-body">
            <SalesLineChart data={salesTimeSeries} color="#111111" />
          </div>
        </div>
        <div className="admin-card" style={{ minWidth: 0 }}>
          <div className="admin-card-header">
            <h2><i className="fas fa-chart-pie" /> Sipariş Durumu Dağılımı</h2>
          </div>
          <div className="admin-card-body">
            <OrderStatusPieChart data={orderStatusBreakdown} statusLabels={STATUS_LABEL} />
          </div>
        </div>
      </div>

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Son Siparişler</h2>
        </div>
        {recentOrders.length === 0 ? (
          <div className="admin-empty">
            <i className="fas fa-shopping-bag" />
            <h3>Henüz sipariş yok</h3>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Sipariş No</th>
                  <th>Müşteri</th>
                  <th>Tutar</th>
                  <th>Durum</th>
                  <th>Tarih</th>
                </tr>
              </thead>
              <tbody>
                {recentOrders.map((o) => (
                  <tr key={o.id}>
                    <td>{o.orderNumber}</td>
                    <td style={{ fontSize: "0.85rem" }}>{o.customerName}</td>
                    <td>{formatPrice(o.total)}</td>
                    <td>
                      <span className={`admin-badge admin-badge-${STATUS_CLASS[o.status] ?? "pending"}`}>
                        {STATUS_LABEL[o.status] ?? o.status}
                      </span>
                    </td>
                    <td style={{ fontSize: "0.85rem" }}>{formatDate(o.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Düşük Stok</h2>
        </div>
        {lowStockProducts.length === 0 ? (
          <div className="admin-empty">
            <i className="fas fa-box" />
            <h3>Düşük stoklu ürün yok</h3>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th></th>
                  <th>Ürün</th>
                  <th>Fiyat</th>
                  <th>Stok</th>
                </tr>
              </thead>
              <tbody>
                {lowStockProducts.map((p) => (
                  <tr key={p.id}>
                    <td>
                      {p.primaryImageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={p.primaryImageUrl} alt="" style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 8 }} />
                      ) : (
                        <div style={{ width: 36, height: 36, borderRadius: 8, background: "var(--admin-surface-2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <i className="fas fa-image" style={{ color: "var(--admin-text-muted)", fontSize: 12 }} />
                        </div>
                      )}
                    </td>
                    <td>{p.name}</td>
                    <td>{formatPrice(p.basePrice)}</td>
                    <td>
                      <span className="admin-badge admin-badge-cancelled">{p.totalStock}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Müşterilerin En Çok Baktığı Ürünler</h2>
        </div>
        {mostViewedProducts.length === 0 ? (
          <div className="admin-empty">
            <i className="fas fa-eye" />
            <h3>Henüz görüntülenme verisi yok</h3>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th></th>
                  <th>Ürün</th>
                  <th>Satıcı</th>
                  <th>Fiyat</th>
                  <th>Görüntülenme</th>
                </tr>
              </thead>
              <tbody>
                {mostViewedProducts.map((p) => (
                  <tr key={p.id}>
                    <td>
                      {p.primaryImageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={p.primaryImageUrl} alt="" style={{ width: 36, height: 36, objectFit: "cover", borderRadius: 8 }} />
                      ) : (
                        <div style={{ width: 36, height: 36, borderRadius: 8, background: "var(--admin-surface-2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <i className="fas fa-image" style={{ color: "var(--admin-text-muted)", fontSize: 12 }} />
                        </div>
                      )}
                    </td>
                    <td>{p.name}</td>
                    <td style={{ fontSize: "0.85rem" }}>{p.vendorStoreName}</td>
                    <td>{formatPrice(p.basePrice)}</td>
                    <td>{p.viewCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
