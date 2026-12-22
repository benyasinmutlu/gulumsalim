"use client";

import { useEffect, useMemo, useState } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import { VENDOR_ADJUSTMENT_KIND_LABEL, VENDOR_ADJUSTMENT_STATUS_LABEL, type AdminCancelOrderItemResult, type AdminItemAdjustment, type AdminOrderDetail, type AdminOrderRow } from "@/lib/types";

const STATUS_LABEL: Record<string, string> = {
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim Edildi",
  cancelled: "İptal",
  refunded: "İade Edildi",
};

// order_items.vendorStatus "pending"i sipariş genelindeki "pending"den farklı
// anlama gelir (bkz. hesabim/siparisler/[orderNumber]/page.tsx ITEM_STATUS_LABEL
// yorumu) - aynı Türkçe karşılık ("Beklemede") burada zaten uygun olduğundan
// metin aynı ama kavramsal olarak ayrı tutulduğu belirtiliyor.
const ITEM_STATUS_LABEL = STATUS_LABEL;

const STATUS_CLASS: Record<string, string> = {
  pending: "pending",
  processing: "processing",
  shipped: "shipped",
  delivered: "delivered",
  cancelled: "cancelled",
  refunded: "inactive",
};

// "ptt_attention": PTT takibi takılan siparişler (N gündür teslim kaydı yok,
// takip sorgulanamıyor ya da hata/iade). Kanıtsız otomatik teslim yapılmaz;
// teslim belgelendiyse kalem gerekçeyle "teslim edildi" yapılır.
const FILTERS = ["Tümü", "pending", "processing", "shipped", "delivered", "cancelled", "refunded", "ptt_attention"] as const;

// Sipariş ilerleme hattı (CRM'lerdeki "deal stage" çubuğunun karşılığı) -
// sadece GERÇEK verisi olan aşamalar bir tarih taşır (createdAt, en erken
// shippedAt); teslim tarihi ayrı bir alan olarak tutulmadığı için uydurulmaz.
const PIPELINE = [
  { key: "pending", label: "Sipariş Alındı", icon: "fa-receipt" },
  { key: "processing", label: "Hazırlanıyor", icon: "fa-box" },
  { key: "shipped", label: "Kargoda", icon: "fa-truck" },
  { key: "delivered", label: "Teslim Edildi", icon: "fa-circle-check" },
] as const;

function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

// bkz. satın alma denetimi PF-8: tarihler her zaman İstanbul saatiyle.
function formatDate(value: string) {
  return new Date(value).toLocaleDateString("tr-TR", { day: "2-digit", month: "2-digit", year: "numeric", timeZone: "Europe/Istanbul" });
}

// bkz. satıcı denetimi VB-1: admin yalnız ödenmiş siparişte hazırlanmayı
// bekleyen/hazırlanan kalemi iptal edebilir (sunucu aynı kuralı uygular).
const CANCELLABLE_ITEM_STATUSES = new Set(["pending", "processing"]);
const PTT_REGISTERED_STATUSES = new Set(["registering", "registration_pending", "registered", "tracking", "delivered"]);

function formatMoney(value: string) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 }) + " ₺";
}

// bkz. kullanıcı isteği: "ürünü hazırlama kargolama iptal ve iade işlemleri
// satıcıda olmalı" - bu sayfa artık SALT OKUNUR bir genel bakış. Admin
// burada durum değiştiremez (önceki denetimde tespit edilen mantık hatası:
// admin panel satıcının işini tekrarlıyordu) - genel durum satıcıların
// kendi kalem durumlarından otomatik hesaplanır (bkz. order.repository.ts
// recomputeOrderStatus). İade/para akışı ayrı bir sayfada (bkz.
// admin/panel/iadeler).
//
// bkz. kullanıcı isteği: "siparişler sayfasının tasarımını crm dashboard
// gibi yap" - ikon istatistik kartları (admin dashboard'daki .admin-fin-stat
// ile aynı dil), sayaçlı durum filtreleri, avatarlı müşteri hücreleri ve
// satır detayının artık tablonun altına gömülü değil sağdan açılan bir
// panelde (slide-over) gösterilmesi - çoğu CRM'de kayıt detayı bu şekilde
// açılır.
export default function OrdersTable({ initialFilter = "Tümü" }: { initialFilter?: (typeof FILTERS)[number] }) {
  const [orders, setOrders] = useState<AdminOrderRow[] | null>(null);
  const [selected, setSelected] = useState<AdminOrderDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>(initialFilter);

  async function load() {
    setOrders(await fetchJson<AdminOrderRow[]>("/admin/orders"));
  }

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!selected) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setSelected(null);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  const [cancellingItemId, setCancellingItemId] = useState<number | null>(null);
  const [cancelNotice, setCancelNotice] = useState<{ kind: "success" | "warning" | "error"; text: string } | null>(null);

  // bkz. satıcı denetimi VB-1: gerekçe + onay ile tek kalem iptali. Para
  // iadesi otomatik değildir; kalem "İadeler" ekranına düşer.
  async function cancelItem(item: AdminOrderDetail["items"][number]) {
    if (!selected) return;
    const pttRegistered = item.shipmentProviderStatus !== null && PTT_REGISTERED_STATUSES.has(item.shipmentProviderStatus);
    const reason = window.prompt(`"${item.productNameSnapshot}" kalemini iptal etme gerekçesi (iade kaydına ve işlem loguna yazılır):`);
    if (reason === null) return;
    if (reason.trim().length < 5) {
      setCancelNotice({ kind: "error", text: "İptal gerekçesi en az 5 karakter olmalıdır." });
      return;
    }
    const confirmText =
      `"${item.productNameSnapshot}" kalemi iptal edilecek, stoğu geri yüklenecek ve para iadesi "İadeler" ekranına düşecek.` +
      (pttRegistered ? " Bu gönderi için PTT ön kabulü var; PTT tarafında elle iptal etmeniz gerekecek." : "") +
      " Devam edilsin mi?";
    if (!window.confirm(confirmText)) return;
    setCancellingItemId(item.id);
    setCancelNotice(null);
    try {
      const result = await mutateJson<AdminCancelOrderItemResult>(`/admin/order-items/${item.id}/cancel`, "POST", { reason: reason.trim() });
      setCancelNotice(
        result.warning
          ? { kind: "warning", text: result.warning }
          : { kind: "success", text: "Kalem iptal edildi. Para iadesini İadeler ekranından tamamlayın." },
      );
      setSelected(await fetchJson<AdminOrderDetail>(`/admin/orders/${selected.id}`));
      load();
    } catch (err) {
      setCancelNotice({ kind: "error", text: err instanceof ClientApiError ? err.message : "Kalem iptal edilemedi" });
    } finally {
      setCancellingItemId(null);
    }
  }

  // Satıcı sözleşmesi §9: müşteriyi aldatma odaklı satışta kalemin ödenen
  // tutarının %100'ü ceza olarak satıcının hakedişinden düşülür.
  async function applyDeceptionPenalty(item: AdminOrderDetail["items"][number]) {
    if (!selected) return;
    const amount = item.paidAmount ?? item.total;
    const reason = window.prompt(`"${item.productNameSnapshot}" için aldatıcı satış cezası gerekçesi (satıcıya bildirilir, işlem loguna yazılır):`);
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setCancelNotice({ kind: "error", text: "Ceza gerekçesi en az 10 karakter olmalıdır." });
      return;
    }
    if (!window.confirm(`Satıcının hakedişinden ${formatMoney(amount)} (kalem tutarının %100'ü) aldatıcı satış cezası düşülecek. Devam edilsin mi?`)) return;
    setCancellingItemId(item.id);
    setCancelNotice(null);
    try {
      await mutateJson(`/admin/order-items/${item.id}/deception-penalty`, "POST", { reason: reason.trim() });
      setCancelNotice({ kind: "success", text: "Aldatıcı satış cezası kaydedildi; bir sonraki hakedişten düşülecek." });
      setSelected(await fetchJson<AdminOrderDetail>(`/admin/orders/${selected.id}`));
    } catch (err) {
      setCancelNotice({ kind: "error", text: err instanceof ClientApiError ? err.message : "Ceza kaydedilemedi" });
    } finally {
      setCancellingItemId(null);
    }
  }

  // Owner kararı (2026-12-15): teslimi satıcı işaretleyemez; PTT takibi,
  // müşteri onayı ya da 10 günlük otomatik onay işaretler. Bunlar işlemediğinde
  // (ör. PTT teslim kaydı hiç gelmedi ama teslim belgelendi) gerekçeli elle
  // düzeltme: hakediş ve 14 günlük süreler bu andan başlar, işlem loguna yazılır.
  async function markItemDelivered(item: AdminOrderDetail["items"][number]) {
    if (!selected) return;
    const reason = window.prompt(`"${item.productNameSnapshot}" kalemini teslim edildi sayma gerekçesi (işlem loguna yazılır):`);
    if (reason === null) return;
    if (reason.trim().length < 5) {
      setCancelNotice({ kind: "error", text: "Gerekçe en az 5 karakter olmalıdır." });
      return;
    }
    if (!window.confirm(`"${item.productNameSnapshot}" teslim edildi sayılacak: müşterinin iade süresi ve satıcının hakediş süresi şimdi başlar. Devam edilsin mi?`)) return;
    setCancellingItemId(item.id);
    setCancelNotice(null);
    try {
      await mutateJson(`/admin/order-items/${item.id}/mark-delivered`, "POST", { reason: reason.trim() });
      setCancelNotice({ kind: "success", text: "Kalem teslim edildi olarak işaretlendi." });
      setSelected(await fetchJson<AdminOrderDetail>(`/admin/orders/${selected.id}`));
      load();
    } catch (err) {
      setCancelNotice({ kind: "error", text: err instanceof ClientApiError ? err.message : "Teslim kaydedilemedi" });
    } finally {
      setCancellingItemId(null);
    }
  }

  async function reverseAdjustment(adjustment: AdminItemAdjustment) {
    if (!selected) return;
    const reason = window.prompt(`${VENDOR_ADJUSTMENT_KIND_LABEL[adjustment.kind]} (${formatMoney(adjustment.amount)}) iptal gerekçesi:`);
    if (reason === null) return;
    if (reason.trim().length < 10) {
      setCancelNotice({ kind: "error", text: "İptal gerekçesi en az 10 karakter olmalıdır." });
      return;
    }
    setCancelNotice(null);
    try {
      await mutateJson(`/admin/vendor-adjustments/${adjustment.id}/reverse`, "POST", { reason: reason.trim() });
      setCancelNotice({ kind: "success", text: "Kesinti iptal edildi; mahsup edilen tutar satıcının bakiyesine geri yazıldı." });
      setSelected(await fetchJson<AdminOrderDetail>(`/admin/orders/${selected.id}`));
    } catch (err) {
      setCancelNotice({ kind: "error", text: err instanceof ClientApiError ? err.message : "Kesinti iptal edilemedi" });
    }
  }

  async function openDetail(id: number) {
    setDetailLoading(true);
    setCancelNotice(null);
    try {
      setSelected(await fetchJson<AdminOrderDetail>(`/admin/orders/${id}`));
    } finally {
      setDetailLoading(false);
    }
  }

  const stats = useMemo(() => {
    const counts: Record<string, number> = { pending: 0, processing: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0, total: 0 };
    let revenue = 0;
    for (const o of orders ?? []) {
      counts[o.status] = (counts[o.status] ?? 0) + 1;
      if (o.status !== "cancelled") revenue += Number(o.total);
    }
    counts.total = orders?.length ?? 0;
    counts.ptt_attention = (orders ?? []).filter((o) => o.pttAttention).length;
    return { counts, revenue };
  }, [orders]);

  const filtered = useMemo(() => {
    if (!orders) return null;
    const q = search.trim().toLowerCase();
    return orders.filter((o) => {
      if (filter === "ptt_attention") {
        if (!o.pttAttention) return false;
      } else if (filter !== "Tümü" && o.status !== filter) return false;
      if (!q) return true;
      return o.orderNumber.toLowerCase().includes(q) || o.customerName.toLowerCase().includes(q) || o.customerEmail.toLowerCase().includes(q);
    });
  }, [orders, search, filter]);

  const isTerminalBad = selected?.status === "cancelled" || selected?.status === "refunded";
  const pipelineIndex = selected ? PIPELINE.findIndex((p) => p.key === selected.status) : -1;
  const earliestShippedAt = selected
    ? selected.items.reduce<string | null>((min, item) => {
        if (!item.shippedAt) return min;
        return !min || item.shippedAt < min ? item.shippedAt : min;
      }, null)
    : null;

  return (
    // bkz. kullanıcı isteği: "siparişler bölümü sayfanın tam ortasında olsun
    // onun üstünde 5 küçük kutu gözüksün bu altında siparişler gözüksün" -
    // önceki halde yanlışlıkla .admin-form-row (2 sütunlu FORM grid'i) sarmalayıcı
    // olarak kullanılmıştı, bu da istatistik kutularıyla sipariş kartını yan yana
    // iki sütuna böldürüyordu. Burada dikey istiflenen, ortalanmış tek sütun var.
    <div style={{ maxWidth: 1100, margin: "0 auto" }}>
      <div className="admin-fin-stats">
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "var(--admin-primary-light)", color: "var(--admin-primary)" }}>
            <i className="fas fa-shopping-bag" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.counts.total}</div>
            <div className="lbl">Toplam Sipariş</div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "var(--admin-accent-light)", color: "var(--admin-accent)" }}>
            <i className="fas fa-lira-sign" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.revenue.toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</div>
            <div className="lbl">Toplam Ciro</div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "rgba(201,138,0,.12)", color: "var(--admin-warning)" }}>
            <i className="fas fa-clock" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.counts.pending}</div>
            <div className="lbl">Bekleyen</div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "rgba(147,51,234,.12)", color: "var(--admin-purple)" }}>
            <i className="fas fa-truck" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.counts.shipped}</div>
            <div className="lbl">Kargoda</div>
          </div>
        </div>
        <div className="admin-fin-stat">
          <div className="admin-fin-stat-icon" style={{ background: "rgba(11,163,107,.12)", color: "var(--admin-success)" }}>
            <i className="fas fa-circle-check" />
          </div>
          <div className="admin-fin-stat-body">
            <div className="val">{stats.counts.delivered}</div>
            <div className="lbl">Teslim Edildi</div>
          </div>
        </div>
      </div>

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Siparişler</h2>
        </div>
        <div className="admin-card-body" style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", paddingBottom: 0 }}>
          <div style={{ position: "relative", maxWidth: 280, flex: 1, minWidth: 200 }}>
            <i className="fas fa-search" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", color: "var(--admin-text-muted)", fontSize: 13 }} />
            <input
              className="admin-form-control"
              style={{ paddingLeft: 32 }}
              placeholder="Sipariş no, müşteri adı veya e-posta ara…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="quick-actions">
            {FILTERS.map((f) => (
              <button
                key={f}
                className={`admin-btn ${filter === f ? "admin-btn-primary" : "admin-btn-secondary"}`}
                onClick={() => setFilter(f)}
                type="button"
              >
                <span className="order-filter-pill">
                  {f === "Tümü" ? "Tümü" : f === "ptt_attention" ? "PTT takibi takılanlar" : (STATUS_LABEL[f] ?? f)}
                  <span className="cnt">{f === "Tümü" ? stats.counts.total : (stats.counts[f] ?? 0)}</span>
                </span>
              </button>
            ))}
          </div>
        </div>

        {orders === null ? (
          <div className="admin-card-body">Yükleniyor...</div>
        ) : filtered && filtered.length === 0 ? (
          <div className="admin-empty">
            <i className="fas fa-shopping-bag" />
            <h3>Sipariş bulunamadı</h3>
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
                {filtered?.map((o) => (
                  <tr key={o.id} style={{ cursor: "pointer" }} onClick={() => openDetail(o.id)}>
                    <td>
                      <a href="#" onClick={(e) => { e.preventDefault(); e.stopPropagation(); openDetail(o.id); }}>
                        {o.orderNumber}
                      </a>
                    </td>
                    <td>
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <div className="customer-avatar">{initials(o.customerName)}</div>
                        <div style={{ fontSize: "0.85rem" }}>
                          {o.customerName}
                          <br />
                          <span style={{ color: "var(--admin-text-muted)" }}>{o.customerEmail}</span>
                        </div>
                      </div>
                    </td>
                    <td>{formatMoney(o.total)}</td>
                    <td>
                      <span className={`admin-badge admin-badge-${STATUS_CLASS[o.status] ?? "pending"}`}>{STATUS_LABEL[o.status] ?? o.status}</span>
                      {o.pttAttention && (
                        <div style={{ fontSize: "0.75rem", color: "var(--admin-error)", marginTop: 4 }}>
                          <i className="fas fa-triangle-exclamation" /> PTT takibi takıldı
                        </div>
                      )}
                    </td>
                    <td style={{ fontSize: "0.85rem" }}>{formatDate(o.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <div className={`order-slideover-backdrop${selected ? " show" : ""}`} onClick={() => setSelected(null)} />
      <div className={`order-slideover${selected ? " show" : ""}`}>
        {selected && (
          <>
            <div className="order-slideover-header">
              <div>
                <h2>Sipariş #{selected.orderNumber}</h2>
                <span className={`admin-badge admin-badge-${STATUS_CLASS[selected.status] ?? "pending"}`} style={{ marginTop: 6, display: "inline-block" }}>
                  {STATUS_LABEL[selected.status] ?? selected.status}
                </span>
              </div>
              <button className="order-slideover-close" onClick={() => setSelected(null)} type="button" aria-label="Kapat">
                <i className="fas fa-xmark" />
              </button>
            </div>

            <div className="order-slideover-body">
              <div className="order-slideover-section">
                <h3>Müşteri</h3>
                <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                  <div className="customer-avatar" style={{ width: 42, height: 42, fontSize: 15 }}>{initials(selected.customerName)}</div>
                  <div>
                    <div style={{ fontWeight: 600 }}>{selected.customerName}</div>
                    <div style={{ fontSize: 12.5, color: "var(--admin-text-muted)" }}>{selected.customerEmail}</div>
                  </div>
                </div>
              </div>

              <div className="order-slideover-section">
                <h3>Durum</h3>
                {isTerminalBad ? (
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <div className="timeline-dot active" style={{ background: "var(--admin-error)", borderColor: "var(--admin-error)" }}>
                      <i className={`fas ${selected.status === "cancelled" ? "fa-xmark" : "fa-rotate-left"}`} />
                    </div>
                    <span style={{ fontSize: 13.5 }}>Bu sipariş {STATUS_LABEL[selected.status]?.toLocaleLowerCase("tr-TR")}.</span>
                  </div>
                ) : (
                  <div className="order-timeline">
                    {PIPELINE.map((stage, i) => {
                      const active = i <= pipelineIndex;
                      const dateLabel = stage.key === "pending" ? formatDate(selected.createdAt) : stage.key === "shipped" && earliestShippedAt ? formatDate(earliestShippedAt) : null;
                      return (
                        <div className="timeline-item" key={stage.key}>
                          <div className={`timeline-dot${active ? " active" : ""}`}>
                            <i className={`fas ${stage.icon}`} />
                          </div>
                          <div className="timeline-content">
                            <h4>{stage.label}</h4>
                            {dateLabel && <p>{dateLabel}</p>}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="order-slideover-section">
                <h3>Ödeme</h3>
                <p style={{ fontSize: 13.5 }}>{selected.paymentProvider} — {selected.paymentStatus}</p>
              </div>

              <div className="order-slideover-section">
                <h3>Teslimat Adresi</h3>
                <p style={{ fontSize: 13.5 }}>
                  {(() => {
                    const addr = selected.shippingAddress as Record<string, unknown>;
                    return [addr?.fullName, addr?.addressLine, addr?.district, addr?.city, addr?.phone]
                      .filter((v): v is string => typeof v === "string" && v.length > 0)
                      .join(", ");
                  })()}
                </p>
              </div>

              {selected.orderNote && (
                <div className="order-slideover-section">
                  <h3>Müşteri Notu</h3>
                  <p style={{ fontSize: 13.5 }}>{selected.orderNote}</p>
                </div>
              )}

              <div className="order-slideover-section">
                <h3>Sipariş Özeti</h3>
                <div className="order-summary-row">
                  <span>Ara Toplam</span>
                  <span>{formatMoney(selected.subtotal)}</span>
                </div>
                {Number(selected.discountAmount) > 0 && (
                  <div className="order-summary-row">
                    <span>İndirim</span>
                    <span>-{formatMoney(selected.discountAmount)}</span>
                  </div>
                )}
                <div className="order-summary-row">
                  <span>Kargo</span>
                  <span>{formatMoney(selected.shippingFee)}</span>
                </div>
                <div className="order-summary-row total">
                  <span>Toplam</span>
                  <span>{formatMoney(selected.total)}</span>
                </div>
              </div>

              <div className="order-slideover-section" style={{ marginBottom: 0 }}>
                <h3>Ürünler</h3>
                {cancelNotice && (
                  <p
                    role="status"
                    style={{
                      fontSize: 13,
                      marginBottom: 8,
                      color: cancelNotice.kind === "error" ? "var(--admin-error)" : cancelNotice.kind === "warning" ? "var(--admin-warning, var(--admin-error))" : "var(--admin-success)",
                    }}
                  >
                    {cancelNotice.text}
                  </p>
                )}
                <div style={{ overflowX: "auto" }}>
                  <table className="admin-table">
                    <thead>
                      <tr>
                        <th>Ürün</th>
                        <th>Satıcı</th>
                        <th>Adet</th>
                        <th>Tutar</th>
                        <th>Durum</th>
                        <th>Kargo</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {selected.items.map((item) => (
                        <tr key={item.id}>
                          <td>
                            {item.productNameSnapshot}
                            {item.variantLabel && <div style={{ fontSize: "0.75rem", color: "var(--admin-text-muted)" }}>{item.variantLabel}</div>}
                          </td>
                          <td style={{ fontSize: "0.85rem" }}>{item.vendorStoreName}</td>
                          <td>{item.quantity}</td>
                          <td>{formatMoney(item.total)}</td>
                          <td>{ITEM_STATUS_LABEL[item.vendorStatus] ?? item.vendorStatus}</td>
                          <td style={{ fontSize: "0.8rem" }}>
                            {item.trackingNumber ? `${item.trackingCarrier} — ${item.trackingNumber}` : "—"}
                            {item.shipmentProviderStatus && PTT_REGISTERED_STATUSES.has(item.shipmentProviderStatus) && (
                              <div style={{ color: "var(--admin-text-muted)" }}>PTT kaydı var</div>
                            )}
                            {item.shipmentProviderLastError && (
                              <div style={{ color: "var(--admin-error)" }}>PTT: {item.shipmentProviderLastErrorText ?? item.shipmentProviderLastError}</div>
                            )}
                            {item.pttAttention && item.vendorStatus === "shipped" && item.inPttPackage !== false && (
                              <div style={{ color: "var(--admin-error)" }}>
                                PTT takibi takıldı (teslim kaydı gelmedi ya da takip sorgulanamıyor). Teslim belgelendiyse &quot;Teslim edildi&quot; ile gerekçeli düzeltin.
                              </div>
                            )}
                            {(item.adjustments ?? []).map((adjustment) => (
                              <div key={adjustment.id} style={{ marginTop: 4, color: adjustment.status === "reversed" ? "var(--admin-text-muted)" : "var(--admin-error)" }}>
                                {VENDOR_ADJUSTMENT_KIND_LABEL[adjustment.kind]}: {formatMoney(adjustment.amount)} ({VENDOR_ADJUSTMENT_STATUS_LABEL[adjustment.status]})
                                {adjustment.status !== "reversed" && (
                                  <button type="button" className="admin-btn admin-btn-secondary admin-btn-sm" style={{ marginLeft: 6 }} onClick={() => reverseAdjustment(adjustment)}>
                                    İptal Et
                                  </button>
                                )}
                              </div>
                            ))}
                          </td>
                          <td style={{ textAlign: "right" }}>
                            {selected.paymentStatus === "paid" && CANCELLABLE_ITEM_STATUSES.has(item.vendorStatus) && (
                              <button
                                type="button"
                                className="admin-btn admin-btn-danger admin-btn-sm"
                                disabled={cancellingItemId !== null}
                                onClick={() => cancelItem(item)}
                              >
                                {cancellingItemId === item.id ? "İptal ediliyor..." : "Kalemi İptal Et"}
                              </button>
                            )}
                            {selected.paymentStatus === "paid" && item.vendorStatus === "shipped" && (
                              <button
                                type="button"
                                className="admin-btn admin-btn-secondary admin-btn-sm"
                                style={{ marginLeft: 6 }}
                                disabled={cancellingItemId !== null}
                                title="PTT teslim kaydı ya da müşteri onayı gelmediğinde gerekçeli elle düzeltme"
                                onClick={() => markItemDelivered(item)}
                              >
                                Teslim Edildi Say
                              </button>
                            )}
                            {selected.paymentStatus === "paid"
                              && !(item.adjustments ?? []).some((adjustment) => adjustment.kind === "deception_penalty" && adjustment.status !== "reversed") && (
                              <button
                                type="button"
                                className="admin-btn admin-btn-secondary admin-btn-sm"
                                style={{ marginLeft: 6 }}
                                disabled={cancellingItemId !== null}
                                title="Müşteriyi aldatma odaklı satış: kalem tutarının %100'ü satıcının hakedişinden düşülür"
                                onClick={() => applyDeceptionPenalty(item)}
                              >
                                Aldatıcı Satış Cezası
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          </>
        )}
        {detailLoading && !selected && (
          <div className="order-slideover-body" style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
            Yükleniyor...
          </div>
        )}
      </div>
    </div>
  );
}
