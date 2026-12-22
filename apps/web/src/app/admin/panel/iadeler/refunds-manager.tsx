"use client";

import { useEffect, useState } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import type { AdminOrphanedPayment, AdminRefundRow, AdminShippingRefundRow } from "@/lib/types";

const STATUS_LABEL: Record<AdminRefundRow["status"], string> = {
  pending: "Satıcı Kararı Bekliyor",
  approved: "Onaylandı, Kargo Bekleniyor",
  rejected: "Reddedildi",
  item_received: "Ürün Teslim Alındı",
  refunding: "İyzico Kontrolü Gerekli",
  refunded: "Para İade Edildi",
};

const STATUS_BADGE: Record<AdminRefundRow["status"], string> = {
  pending: "pending",
  approved: "active",
  rejected: "cancelled",
  item_received: "active",
  refunding: "pending",
  refunded: "active",
};

const FILTERS: { value: AdminRefundRow["status"] | ""; label: string }[] = [
  { value: "", label: "Tümü" },
  { value: "pending", label: "Satıcı Kararı Bekliyor" },
  { value: "approved", label: "Kargo Bekleniyor" },
  { value: "item_received", label: "İade Bekliyor" },
  { value: "refunding", label: "Kontrol Gerekli" },
  { value: "refunded", label: "Tamamlandı" },
  { value: "rejected", label: "Reddedilen" },
];

// bkz. satıcı denetimi C1: satıcının bu kadar gündür yanıtlamadığı müşteri
// iade talebi vurgulanır; yönetici satıcı adına gerekçeyle karar verebilir.
const STALE_VENDOR_DAYS = 3;

function daysSince(iso: string): number {
  return Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000);
}

function tl(value: string) {
  return Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 }) + " ₺";
}

// bkz. kullanıcı isteği: "iadeyi onaylarsa satıcı ... ürün satıcıya teslim
// edildiğinden emin olduğumuzda müşteriye parasını iade edeceğiz" - onay/red
// kararı satıcının işidir (bkz. satici panel); admin satıcı "ürünü teslim
// aldım" dedikten sonra gerçek parasal iadeyi (iyzico) tetikler. Satıcı askıda
// ya da yanıt vermiyorsa admin bekleyen talebi satıcı adına gerekçeyle
// onaylayabilir/reddedebilir (satıcı denetimi C1, denetim günlüğüne yazılır).
export default function RefundsManager() {
  const [data, setData] = useState<{ items: AdminRefundRow[]; counts: Record<string, number> } | null>(null);
  const [status, setStatus] = useState<AdminRefundRow["status"] | "">("");
  const [busyId, setBusyId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  // bkz. muhasebe denetim raporu H1: sipariş zaman aşımıyla iptal edildikten
  // sonra iyzico'nun başarılı bildirdiği (parası çekilmiş) ödemeler.
  const [orphaned, setOrphaned] = useState<AdminOrphanedPayment[]>([]);
  const [ackBusyId, setAckBusyId] = useState<number | null>(null);
  // Sepet v2 kargo ücreti iadeleri: normalde kalem iadesiyle birlikte yapılır;
  // burada yalnız bekleyen (hata) ve iyzico kontrolü gerekenler görünür.
  const [shippingRefunds, setShippingRefunds] = useState<AdminShippingRefundRow[]>([]);
  const [shippingBusyId, setShippingBusyId] = useState<number | null>(null);

  async function load() {
    const params = status ? `?status=${status}` : "";
    const [refunds, orphanedPayments, shipping] = await Promise.all([
      fetchJson<{ items: AdminRefundRow[]; counts: Record<string, number> }>(`/admin/refunds${params}`),
      fetchJson<{ items: AdminOrphanedPayment[] }>("/admin/accounting/orphaned-payments").catch(() => ({ items: [] })),
      fetchJson<{ items: AdminShippingRefundRow[] }>("/admin/shipping-refunds").catch(() => ({ items: [] as AdminShippingRefundRow[] })),
    ]);
    setData(refunds);
    setOrphaned(orphanedPayments.items);
    setShippingRefunds(shipping.items.filter((row) => row.refundStatus !== "refunded"));
  }

  async function releaseShipping(id: number, amount: string) {
    if (!confirm(`Müşteriye ${tl(amount)} kargo ücreti iadesi yapılacak. Onaylıyor musunuz?`)) return;
    setShippingBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/shipping-refunds/${id}/release`, "POST");
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Kargo ücreti iadesi başarısız oldu");
    } finally {
      setShippingBusyId(null);
    }
  }

  async function reconcileShipping(id: number, providerStatus: "refunded" | "not_refunded") {
    const message = providerStatus === "refunded"
      ? "iyzico panelinde bu kargo ücreti iadesinin gerçekten tamamlandığını gördünüz mü? Yerel kayıt tamamlanacak."
      : "iyzico panelinde kargo ücreti iadesinin yapılmadığını doğruladınız mı? Kayıt yeniden iade edilebilir duruma açılacak.";
    if (!confirm(message)) return;
    setShippingBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/shipping-refunds/${id}/reconcile`, "POST", { providerStatus });
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Kargo iadesi mutabakatı kaydedilemedi");
    } finally {
      setShippingBusyId(null);
    }
  }

  async function acknowledge(id: number) {
    const note = prompt("Bu ödeme için ne yapıldı? (ör. iyzico panelinden iade edildi, müşteriyle iletişime geçildi)");
    if (!note || note.trim().length < 3) return;
    setAckBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/accounting/outbox/${id}/acknowledge`, "POST", { note: note.trim() });
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "İnceleme notu kaydedilemedi");
    } finally {
      setAckBusyId(null);
    }
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  async function decideOnBehalf(id: number, action: "approve" | "reject") {
    const reason = prompt(action === "approve"
      ? "Satıcı adına ONAY gerekçesi (müşteriye ve satıcıya gösterilir, en az 5 karakter):"
      : "Satıcı adına RED gerekçesi (müşteriye ve satıcıya gösterilir, en az 5 karakter):");
    if (!reason || reason.trim().length < 5) return;
    setBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/refunds/${id}/decide`, "POST", { action, reason: reason.trim() });
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Karar kaydedilemedi");
    } finally {
      setBusyId(null);
    }
  }

  async function release(id: number, amount: string) {
    if (!confirm(`Müşteriye ${tl(amount)} gerçek para iadesi yapılacak. Onaylıyor musunuz?`)) return;
    setBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/refunds/${id}/release`, "POST");
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "İade işlemi başarısız oldu");
    } finally {
      setBusyId(null);
    }
  }

  async function reconcile(id: number, providerStatus: "refunded" | "not_refunded") {
    const message = providerStatus === "refunded"
      ? "iyzico panelinde bu iadenin gerçekten tamamlandığını gördünüz mü? Bu işlem yerel kaydı tamamlayacak ve satıcı bakiyesini düzeltecek."
      : "iyzico panelinde para iadesinin yapılmadığını doğruladınız mı? Kayıt yeniden iade edilebilir duruma açılacak.";
    if (!confirm(message)) return;
    setBusyId(id);
    setError(null);
    try {
      await mutateJson(`/admin/refunds/${id}/reconcile`, "POST", { providerStatus });
      await load();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "İade mutabakatı kaydedilemedi");
    } finally {
      setBusyId(null);
    }
  }

  const total = data ? Object.values(data.counts).reduce((sum, n) => sum + n, 0) : 0;

  return (
    <div>
      <div className="admin-order-stats">
        <div className="admin-order-stat"><strong>{total}</strong> <span style={{ color: "var(--admin-text-muted)" }}>Toplam İade</span></div>
        <div className="admin-order-stat"><strong style={{ color: "var(--admin-warning)" }}>{data?.counts.pending ?? 0}</strong> <span style={{ color: "var(--admin-text-muted)" }}>Satıcı Kararı Bekliyor</span></div>
        <div className="admin-order-stat"><strong style={{ color: "var(--admin-info)" }}>{data?.counts.item_received ?? 0}</strong> <span style={{ color: "var(--admin-text-muted)" }}>İade Bekliyor (Sizde)</span></div>
        <div className="admin-order-stat"><strong style={{ color: "var(--admin-warning)" }}>{data?.counts.refunding ?? 0}</strong> <span style={{ color: "var(--admin-text-muted)" }}>İyzico Kontrolü</span></div>
        <div className="admin-order-stat"><strong style={{ color: "var(--admin-success)" }}>{data?.counts.refunded ?? 0}</strong> <span style={{ color: "var(--admin-text-muted)" }}>Tamamlanan</span></div>
      </div>

      {error && (
        <div className="admin-card">
          <div className="admin-card-body" style={{ color: "var(--admin-error)" }}>{error}</div>
        </div>
      )}

      {orphaned.some((p) => !p.reviewedAt) && (
        <div className="admin-card">
          <div className="admin-card-header">
            <h2 style={{ color: "var(--admin-error)" }}>Eşleşmeyen Ödemeler</h2>
          </div>
          <div className="admin-card-body" style={{ fontSize: "0.85rem" }}>
            <p style={{ marginTop: 0 }}>
              Bu siparişler ödeme alınamadı diye iptal edildi (zaman aşımı ya da başarısız deneme), ardından iyzico başarılı ödeme bildirdi: müşteriden
              para çekildi ama sipariş iptal ve stok serbest. Sistem otomatik iade yapmaz ve siparişi yeniden açmaz. iyzico
              panelinden ödemeyi kontrol edip iade edin ya da müşteriyle iletişime geçin, ardından yaptığınızı not ederek işaretleyin.
            </p>
            <div style={{ overflowX: "auto" }}>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Sipariş</th>
                    <th>iyzico paymentId</th>
                    <th>Tahsil Edilen</th>
                    <th>Tespit</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {orphaned
                    .filter((p) => !p.reviewedAt)
                    .map((p) => (
                      <tr key={p.id}>
                        <td>{p.orderNumber ?? p.payload.orderNumber ?? "—"}</td>
                        <td style={{ wordBreak: "break-all" }}>{p.payload.paymentId ?? "—"}</td>
                        <td style={{ fontWeight: 700 }}>{p.payload.paidPrice ? tl(p.payload.paidPrice) : "—"}</td>
                        <td>
                          {new Date(p.createdAt).toLocaleString("tr-TR")}
                          {/* bkz. satın alma denetimi PF-1 takibi: iyzico SUCCESS dedi ama tutar/imza doğrulanmadı. */}
                          {p.payload.verified === false && <div style={{ color: "var(--admin-error)" }}>Doğrulanmadı: iyzico panelinden tutarı kontrol edin</div>}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button className="admin-btn admin-btn-secondary admin-btn-sm" disabled={ackBusyId === p.id} onClick={() => acknowledge(p.id)}>
                            {ackBusyId === p.id ? "Kaydediliyor..." : "İncelendi"}
                          </button>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {shippingRefunds.length > 0 && (
        <div className="admin-card">
          <div className="admin-card-header">
            <h2>Kargo Ücreti İadeleri</h2>
          </div>
          <div className="admin-card-body" style={{ fontSize: "0.85rem" }}>
            <p style={{ marginTop: 0 }}>
              Satıcının siparişteki son ürünü iptal/iade edildiğinde müşterinin o satıcı için ödediği kargo ücreti de iade edilir
              (Mesafeli Sözleşmeler Yönetmeliği md.15). Normalde ürün iadesiyle birlikte otomatik yapılır; burada kalanlar bekleyen ya da
              iyzico kontrolü gereken kargo iadeleridir.
            </p>
            <div style={{ overflowX: "auto" }}>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Sipariş</th>
                    <th>Satıcı</th>
                    <th>Müşteri</th>
                    <th>Kargo Ücreti</th>
                    <th>Durum</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  {shippingRefunds.map((s) => (
                    <tr key={s.id}>
                      <td>{s.orderNumber}</td>
                      <td style={{ fontSize: "0.85rem" }}>{s.vendorStoreName}</td>
                      <td style={{ fontSize: "0.85rem" }}>{s.customerName}</td>
                      <td style={{ fontWeight: 700, color: "var(--admin-error)" }}>{tl(s.refundAmount)}</td>
                      <td>
                        <span className={`admin-badge admin-badge-${s.refundStatus === "pending" ? "active" : "pending"}`}>
                          {s.refundStatus === "pending" ? "Para İadesi Bekliyor" : "İyzico Kontrolü Gerekli"}
                        </span>
                      </td>
                      <td style={{ textAlign: "right" }}>
                        {s.refundStatus === "pending" && (
                          <button className="admin-btn admin-btn-success admin-btn-sm" disabled={shippingBusyId === s.id} onClick={() => releaseShipping(s.id, s.refundAmount)}>
                            {shippingBusyId === s.id ? "İşleniyor..." : "Kargo Ücretini İade Et"}
                          </button>
                        )}
                        {s.refundStatus === "refunding" && (
                          <div style={{ display: "grid", gap: 6, minWidth: 180 }}>
                            <small style={{ color: "var(--admin-warning)", display: "block" }}>
                              Otomatik tekrar kapalıdır. Önce iyzico panelinden kontrol edin.
                            </small>
                            {s.providerRefundRef && (
                              <small style={{ display: "block", wordBreak: "break-all", color: "var(--admin-text-muted)" }}>
                                conversationId: {s.providerRefundRef}
                              </small>
                            )}
                            <button className="admin-btn admin-btn-success admin-btn-sm" disabled={shippingBusyId === s.id} onClick={() => reconcileShipping(s.id, "refunded")}>
                              Panelde İade Edilmiş
                            </button>
                            <button className="admin-btn admin-btn-secondary admin-btn-sm" disabled={shippingBusyId === s.id} onClick={() => reconcileShipping(s.id, "not_refunded")}>
                              İade Olmamış, Yeniden Aç
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>İadeler</h2>
          <div className="quick-actions">
            {FILTERS.map((f) => (
              <button
                key={f.value}
                className={status === f.value ? "admin-btn admin-btn-primary admin-btn-sm" : "admin-btn admin-btn-secondary admin-btn-sm"}
                onClick={() => setStatus(f.value)}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>
        {data === null ? (
          <div className="admin-card-body">Yükleniyor...</div>
        ) : data.items.length === 0 ? (
          <div className="admin-empty">
            <i className="fas fa-undo" />
            <h3>Bu filtrede iade talebi yok</h3>
          </div>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Sipariş</th>
                  <th>Ürün</th>
                  <th>Satıcı</th>
                  <th>Müşteri</th>
                  <th>Tutar</th>
                  <th>Sebep / Fotoğraflar</th>
                  <th>İade Kargo Bilgisi</th>
                  <th>Durum</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((r) => (
                  <tr key={r.id}>
                    <td>{r.orderNumber}</td>
                    <td>{r.productNameSnapshot}</td>
                    <td style={{ fontSize: "0.85rem" }}>{r.vendorStoreName}</td>
                    <td style={{ fontSize: "0.85rem" }}>{r.customerName}</td>
                    <td style={{ fontWeight: 700, color: "var(--admin-error)" }}>
                      {tl(r.refundAmount)}
                      {/* bkz. muhasebe denetim raporu B4: iade, iyzico'nun bu kalem için tahsil ettiği tutarla sınırlı. */}
                      {r.refundAmount !== r.total && (
                        <div style={{ fontSize: "0.75rem", fontWeight: 400, color: "var(--admin-text-muted)" }}>Kalem: {tl(r.total)}</div>
                      )}
                    </td>
                    <td style={{ fontSize: "0.85rem", maxWidth: 220 }}>
                      {/* bkz. satıcı denetimi VB-1: admin iptali de kargolanmamış kalemin iadesidir. */}
                      {(r.source === "vendor_cancel" || r.source === "admin" || r.source === "customer_cancel") && (
                        <div style={{ marginBottom: 4 }}>
                          <span className="admin-badge admin-badge-pending">
                            {r.source === "admin" ? "Admin İptali" : r.source === "customer_cancel" ? "Müşteri İptali" : "Satıcı İptali"}
                          </span>
                        </div>
                      )}
                      {r.reason}
                      {r.photos.length > 0 && (
                        <div style={{ display: "flex", gap: 4, marginTop: 4, flexWrap: "wrap" }}>
                          {r.photos.map((p) => (
                            <a key={p} href={p} target="_blank" rel="noreferrer">
                              {/* İade kanıtı dinamik upload URL'idir. */}
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={p} alt="" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 4 }} />
                            </a>
                          ))}
                        </div>
                      )}
                    </td>
                    <td style={{ fontSize: "0.8rem" }}>
                      {r.source === "vendor_cancel" || r.source === "admin" || r.source === "customer_cancel"
                        ? "Kargolanmadı (iade kargosu yok)"
                        : r.returnTrackingNumber ? `${r.returnTrackingCarrier} — ${r.returnTrackingNumber}` : "—"}
                      {r.receivedByVendorAt && <div style={{ color: "var(--admin-success)" }}>Satıcı teslim aldı</div>}
                    </td>
                    <td>
                      <span className={`admin-badge admin-badge-${STATUS_BADGE[r.status]}`}>
                        {(r.source === "vendor_cancel" || r.source === "admin" || r.source === "customer_cancel") && r.status === "item_received" ? "Para İadesi Bekliyor (İptal)" : STATUS_LABEL[r.status]}
                      </span>
                      <div style={{ fontSize: "0.75rem", color: r.status === "pending" && daysSince(r.requestedAt) >= STALE_VENDOR_DAYS ? "var(--admin-error)" : "var(--admin-text-muted)", marginTop: 4 }}>
                        {daysSince(r.requestedAt) === 0 ? "Bugün açıldı" : `${daysSince(r.requestedAt)} gün önce açıldı`}
                        {r.status === "pending" && daysSince(r.requestedAt) >= STALE_VENDOR_DAYS ? " · satıcı yanıt vermiyor" : ""}
                      </div>
                      {r.adminNote && r.source === "customer" && (
                        <div style={{ fontSize: "0.75rem", color: "var(--admin-text-muted)", marginTop: 4 }}>Yönetim notu: {r.adminNote}</div>
                      )}
                    </td>
                    <td style={{ textAlign: "right" }}>
                      {r.status === "pending" && r.source === "customer" && (
                        <div style={{ display: "grid", gap: 6, minWidth: 170 }}>
                          <small style={{ color: "var(--admin-text-muted)", display: "block" }}>Satıcı adına karar (gerekçeli, kayda geçer)</small>
                          <button className="admin-btn admin-btn-success admin-btn-sm" disabled={busyId === r.id} onClick={() => decideOnBehalf(r.id, "approve")}>
                            Satıcı Adına Onayla
                          </button>
                          <button className="admin-btn admin-btn-secondary admin-btn-sm" disabled={busyId === r.id} onClick={() => decideOnBehalf(r.id, "reject")}>
                            Satıcı Adına Reddet
                          </button>
                        </div>
                      )}
                      {r.status === "item_received" && (
                        <button className="admin-btn admin-btn-success admin-btn-sm" disabled={busyId === r.id} onClick={() => release(r.id, r.refundAmount)}>
                          {busyId === r.id ? "İşleniyor..." : "Parayı İade Et"}
                        </button>
                      )}
                      {r.status === "refunding" && (
                        <div style={{ display: "grid", gap: 6, minWidth: 180 }}>
                          <small style={{ color: "var(--admin-warning)", display: "block" }}>
                            Otomatik tekrar kapalıdır. Önce iyzico panelinden kontrol edin.
                          </small>
                          {r.providerRefundRef && (
                            <small style={{ display: "block", wordBreak: "break-all", color: "var(--admin-text-muted)" }}>
                              conversationId: {r.providerRefundRef}
                            </small>
                          )}
                          <button className="admin-btn admin-btn-success admin-btn-sm" disabled={busyId === r.id} onClick={() => reconcile(r.id, "refunded")}>
                            Panelde İade Edilmiş
                          </button>
                          <button className="admin-btn admin-btn-secondary admin-btn-sm" disabled={busyId === r.id} onClick={() => reconcile(r.id, "not_refunded")}>
                            İade Olmamış, Yeniden Aç
                          </button>
                        </div>
                      )}
                    </td>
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
