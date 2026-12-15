"use client";

import VendorLoadFailure from "../vendor-load-failure";

import { Fragment, useEffect, useMemo, useState } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorOrderItem, VendorRefund } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import ConfirmDialog from "../confirm-dialog";
import { refundStatusBadge } from "../refund-status";

// bkz. kullanıcı isteği: "100 tane sipariş olduğunda kafası karışmasın" -
// durum filtresi + arama + sayfalama olmadan tek uzun bir tabloda yüzlerce
// satır arasında hazırlanması gereken siparişi bulmak pratik değildi.
const PAGE_SIZE = 15;
// bkz. mağaza UI denetimi VU-17: admin para iadesi kalemi "refunded" yapar.
const FILTERS = ["Tümü", "pending", "processing", "shipped", "delivered", "cancelled", "refunded"] as const;

const CARRIER_OPTIONS = ["Yurtiçi Kargo", "Aras Kargo", "MNG Kargo", "PTT Kargo", "Sürat Kargo", "UPS", "DHL", "FedEx", "Diğer"];

const STATUS_LABEL: Record<VendorOrderItem["vendorStatus"], string> = {
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim Edildi",
  cancelled: "İptal",
  refunded: "İade Edildi",
};

const STATUS_CLASS: Record<VendorOrderItem["vendorStatus"], string> = {
  pending: "warn",
  processing: "info",
  shipped: "purple",
  delivered: "success",
  cancelled: "danger",
  refunded: "muted",
};

// Owner kararı (2026-12-15): "teslim edildi" artık satıcının tıklaması değil
// (cayma süresi, hakediş blokajı ve komisyon tahakkuku teslimle başlar). PTT
// gönderisi PTT teslim kaydıyla, diğer kargolar müşteri onayıyla ya da
// kargoya verilişten 10 gün sonra otomatik teslim sayılır; API satıcının
// "delivered" isteğini 409 ile reddeder.
const NEXT_ACTION: Partial<Record<VendorOrderItem["vendorStatus"], { label: string; next: string }>> = {
  pending: { label: "Hazırlanıyor Olarak İşaretle", next: "processing" },
  processing: { label: "Kargoya Ver", next: "shipped" },
};

const DELIVERY_RULE_TEXT =
  "PTT gönderileri teslimde otomatik işaretlenir; diğer kargolarda müşteri onaylar ya da kargoya verilişten 10 gün sonra otomatik teslim sayılır.";

// bkz. mağaza UI denetimi VU-6/VU-8: API yalnızca henüz kargolanmamış
// kalemlerin iptaline ve PTT kaydına izin verir.
const OPEN_ITEM_STATUSES: VendorOrderItem["vendorStatus"][] = ["pending", "processing"];

// bkz. mağaza UI denetimi VU-7: geri alınamayan işlemler onay penceresinden geçer.
type PendingConfirm =
  | { kind: "cancel"; item: VendorOrderItem }
  | { kind: "reject"; item: VendorOrderItem; refund: VendorRefund }
  | { kind: "receivedWithoutTracking"; item: VendorOrderItem; refund: VendorRefund };

function confirmCopy(pending: PendingConfirm): { title: string; body: string; confirmLabel: string; danger: boolean } {
  switch (pending.kind) {
    case "cancel":
      return {
        title: "Sipariş kalemi iptal edilsin mi?",
        body: "Bu siparişin ödemesi alınmış olduğu için iptal ettiğinizde müşteriye para iadesi süreci başlatılır (iade, yönetici onayıyla tamamlanır) ve ürünün stoğu geri yüklenir. Bu işlem geri alınamaz.",
        confirmLabel: "Evet, İptal Et",
        danger: true,
      };
    case "reject":
      return {
        title: "İade talebi reddedilsin mi?",
        body: "Bu karar kesindir ve geri alınamaz. Müşteri, iade talebinin reddedildiğini ve varsa yazdığınız notu görecek.",
        confirmLabel: "İadeyi Reddet",
        danger: true,
      };
    case "receivedWithoutTracking":
      return {
        title: "Ürünü teslim aldınız mı?",
        body: "Müşteri iade kargo takip bilgisi girmedi. Ürünü gerçekten elinize aldıysanız onaylayın; para iadesi yönetici onayına gönderilir ve bu adım geri alınamaz.",
        confirmLabel: "Teslim Aldım",
        danger: false,
      };
  }
}

const PTT_STATUS_LABEL: Record<NonNullable<VendorOrderItem["shipmentProviderStatus"]>, string> = {
  not_registered: "PTT kaydı oluşturulmadı",
  registering: "PTT'ye kaydediliyor",
  registration_pending: "PTT sonucu doğrulanıyor",
  registered: "PTT kaydı hazır",
  registration_failed: "PTT kaydı başarısız",
  tracking: "PTT tarafından taşınıyor",
  delivered: "PTT teslim etti",
  cancelled: "PTT kaydı iptal",
};

// Geciken sipariş tespiti (SLA): yüksek hacimde (günde 100 sipariş) satıcı,
// hangi siparişlere öncelik vermesi gerektiğini tek bakışta görsün. Yalnızca
// aksiyon bekleyen durumlar (pending/processing) izlenir; kargolanan/teslim
// edilen siparişler "zamanında" sayılır.
const SLA_HOURS: Partial<Record<VendorOrderItem["vendorStatus"], { warn: number; over: number }>> = {
  pending: { warn: 12, over: 24 },
  processing: { warn: 24, over: 48 },
};
function hoursSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 36e5;
}
function orderUrgency(item: VendorOrderItem): "overdue" | "warning" | "ok" {
  const sla = SLA_HOURS[item.vendorStatus];
  if (!sla) return "ok";
  // Geç kargo cezası: ödemeden itibaren 48 iş saati (hafta sonu/resmi tatil
  // hariç). Sunucunun hesapladığı son tarih varsa ona göre uyarılır.
  if (item.shipByDeadline) {
    const left = (new Date(item.shipByDeadline).getTime() - Date.now()) / 36e5;
    if (left <= 0) return "overdue";
    if (left <= 12) return "warning";
    return "ok";
  }
  const h = hoursSince(item.orderCreatedAt);
  if (h >= sla.over) return "overdue";
  if (h >= sla.warn) return "warning";
  return "ok";
}
function ageLabel(iso: string): string {
  const h = hoursSince(iso);
  if (h < 1) return "az önce";
  if (h < 24) return `${Math.floor(h)} saat önce`;
  return `${Math.floor(h / 24)} gün önce`;
}

export default function OrdersTable({ initialFilter = "Tümü" }: { initialFilter?: (typeof FILTERS)[number] }) {
  const [items, setItems] = useState<VendorOrderItem[] | null>(null);
  const [refunds, setRefunds] = useState<VendorRefund[]>([]);
  // bkz. mağaza UI denetimi VU-5: tek bir busyId, B satırında işlem başlayınca
  // A satırının isteği sürerken butonlarını yeniden açıyordu.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const [confirmAction, setConfirmAction] = useState<PendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [shippingDraftId, setShippingDraftId] = useState<number | null>(null);
  const [carrier, setCarrier] = useState(CARRIER_OPTIONS[0]);
  const [customCarrier, setCustomCarrier] = useState("");
  const [trackingNumber, setTrackingNumber] = useState("");
  const [pttDraftId, setPttDraftId] = useState<number | null>(null);
  const [pttWeight, setPttWeight] = useState("");
  const [pttWidth, setPttWidth] = useState("");
  const [pttLength, setPttLength] = useState("");
  const [pttHeight, setPttHeight] = useState("");
  const [pttMessage, setPttMessage] = useState<{ itemId: number; text: string; error: boolean } | null>(null);
  // bkz. mağaza UI denetimi VU-24: not taslağı iade id'sine bağlı - A iadesine
  // yazılan not B iadesi açıldığında oraya taşınıp gönderilmesin.
  const [refundNotes, setRefundNotes] = useState<Record<number, string>>({});
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>(initialFilter);
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [page, setPage] = useState(1);

  // bkz. mağaza UI denetimi VU-5: ilk yükleme hata verirse sayfa sonsuza dek
  // "Yükleniyor..." kalıyordu; artık hata mesajı + "Tekrar Dene" gösterilir.
  async function load() {
    try {
      const [orderItems, refundRows] = await Promise.all([
        fetchJson<VendorOrderItem[]>("/vendor/orders"),
        fetchJson<VendorRefund[]>("/vendor/refunds"),
      ]);
      setItems(orderItems);
      setRefunds(refundRows);
      setLoadError(null);
    } catch (err) {
      setLoadError(handleVendorApiError(err, "Siparişler yüklenemedi"));
    }
  }

  function setBusy(key: string, on: boolean) {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function setRowError(itemId: number, message: string | null) {
    setRowErrors((prev) => {
      const next = { ...prev };
      if (message) next[itemId] = message;
      else delete next[itemId];
      return next;
    });
  }

  // bkz. mağaza UI denetimi VU-5: her satır işlemi hatayı yakalar ve API'nin
  // mesajını o satırda gösterir (409 yarış, 400 doğrulama, 401/403 oturum).
  async function runRowAction(itemId: number, key: string, fallback: string, action: () => Promise<void>) {
    setBusy(key, true);
    setRowError(itemId, null);
    try {
      await action();
    } catch (err) {
      setRowError(itemId, handleVendorApiError(err, fallback));
    } finally {
      setBusy(key, false);
    }
  }

  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  useEffect(() => {
    void load().catch(() => setInitialLoadFailed(true));
  }, []);

  useEffect(() => {
    setPage(1);
  }, [search, filter, overdueOnly]);

  const stats = useMemo(() => {
    const counts: Record<string, number> = { pending: 0, processing: 0, shipped: 0, delivered: 0, cancelled: 0, refunded: 0, total: 0 };
    for (const item of items ?? []) counts[item.vendorStatus] = (counts[item.vendorStatus] ?? 0) + 1;
    counts.total = items?.length ?? 0;
    return counts;
  }, [items]);

  const overdueCount = useMemo(() => (items ?? []).filter((i) => orderUrgency(i) === "overdue").length, [items]);
  const warningCount = useMemo(() => (items ?? []).filter((i) => orderUrgency(i) === "warning").length, [items]);

  const filtered = useMemo(() => {
    if (!items) return null;
    const q = search.trim().toLowerCase();
    return items.filter((item) => {
      if (filter !== "Tümü" && item.vendorStatus !== filter) return false;
      if (overdueOnly && orderUrgency(item) === "ok") return false;
      if (!q) return true;
      // bkz. VB-11: API müşteri e-postasını artık döndürmeyebilir, tamamlanan
      // kalemlerde teslimat adresi null gelebilir.
      return (
        item.orderNumber.toLowerCase().includes(q) ||
        item.productNameSnapshot.toLowerCase().includes(q) ||
        (item.customerEmail ?? "").toLowerCase().includes(q) ||
        (item.shippingAddress?.fullName ?? "").toLowerCase().includes(q)
      );
    });
  }, [items, search, filter, overdueOnly]);

  const pageCount = filtered ? Math.max(1, Math.ceil(filtered.length / PAGE_SIZE)) : 1;
  // bkz. mağaza UI denetimi VU-24: liste küçülünce (ör. işlem sonrası) boş
  // sayfada kalınmasın.
  const currentPage = Math.min(page, pageCount);
  const paged = filtered?.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE) ?? null;

  async function updateStatus(item: VendorOrderItem, status: string, fallback: string) {
    await runRowAction(item.id, `item:${item.id}`, fallback, async () => {
      await mutateJson(`/vendor/orders/${item.id}`, "PATCH", { status });
      await load();
    });
  }

  async function advance(item: VendorOrderItem) {
    const action = NEXT_ACTION[item.vendorStatus];
    if (!action) return;
    // bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek" -
    // "shipped"e geçerken önce kargo bilgisi formu açılır, aksiyon
    // buradan değil formun "Kargoya Verildi Olarak Kaydet" butonundan tetiklenir.
    if (action.next === "shipped") {
      setShippingDraftId(item.id);
      // bkz. mağaza UI denetimi VU-8: PTT kaydı barkodu ve "PTT Kargo"yu
      // kaleme zaten yazıyor; form sıfırlanınca varsayılan "Yurtiçi Kargo"
      // yanlış taşıyıcıyı kaydediyordu.
      const knownCarrier = item.trackingCarrier && CARRIER_OPTIONS.includes(item.trackingCarrier) ? item.trackingCarrier : null;
      setCarrier(knownCarrier ?? (item.trackingCarrier ? "Diğer" : CARRIER_OPTIONS[0]));
      setCustomCarrier(!knownCarrier && item.trackingCarrier ? item.trackingCarrier : "");
      setTrackingNumber(item.trackingNumber ?? "");
      return;
    }
    await updateStatus(item, action.next, "Sipariş durumu güncellenemedi");
  }

  async function confirmShipping(item: VendorOrderItem) {
    const resolvedCarrier = carrier === "Diğer" ? customCarrier.trim() : carrier;
    if (!resolvedCarrier || !trackingNumber.trim()) return;
    await runRowAction(item.id, `item:${item.id}`, "Kargo bilgisi kaydedilemedi", async () => {
      await mutateJson(`/vendor/orders/${item.id}`, "PATCH", {
        status: "shipped",
        trackingCarrier: resolvedCarrier,
        trackingNumber: trackingNumber.trim(),
      });
      setShippingDraftId(null);
      await load();
    });
  }

  async function registerWithPtt(item: VendorOrderItem) {
    if (!item.shipmentId) return;
    const key = `item:${item.id}`;
    setBusy(key, true);
    setPttMessage(null);
    try {
      const numericWeight = Number(pttWeight);
      const body = numericWeight > 0
        ? {
            package: {
              weightGrams: Math.round(numericWeight),
              ...(Number(pttWidth) > 0 ? { widthCm: Number(pttWidth) } : {}),
              ...(Number(pttLength) > 0 ? { lengthCm: Number(pttLength) } : {}),
              ...(Number(pttHeight) > 0 ? { heightCm: Number(pttHeight) } : {}),
            },
          }
        : {};
      await mutateJson(`/vendor/shipments/${item.shipmentId}/ptt/register`, "POST", body);
      setPttDraftId(null);
      setPttMessage({ itemId: item.id, text: "PTT gönderi kaydı güvenli biçimde alındı.", error: false });
      await load();
    } catch (error) {
      setPttMessage({ itemId: item.id, text: handleVendorApiError(error, "PTT kaydı oluşturulamadı"), error: true });
    } finally {
      setBusy(key, false);
    }
  }

  async function refreshPtt(item: VendorOrderItem) {
    if (!item.shipmentId) return;
    const key = `item:${item.id}`;
    setBusy(key, true);
    setPttMessage(null);
    try {
      await mutateJson(`/vendor/shipments/${item.shipmentId}/ptt/refresh`, "POST");
      setPttMessage({ itemId: item.id, text: "PTT takip bilgisi güncellendi.", error: false });
      await load();
    } catch (error) {
      setPttMessage({ itemId: item.id, text: handleVendorApiError(error, "PTT takip bilgisi güncellenemedi"), error: true });
    } finally {
      setBusy(key, false);
    }
  }

  async function decideRefund(item: VendorOrderItem, refund: VendorRefund, action: "approve" | "reject") {
    const vendorNote = (refundNotes[refund.id] ?? "").trim();
    await runRowAction(item.id, `refund:${refund.id}`, action === "approve" ? "İade onaylanamadı" : "İade reddedilemedi", async () => {
      await mutateJson(`/vendor/refunds/${refund.id}`, "PATCH", { action, vendorNote: vendorNote || undefined });
      setRefundNotes((prev) => {
        const next = { ...prev };
        delete next[refund.id];
        return next;
      });
      await load();
    });
  }

  async function markReceived(item: VendorOrderItem, refund: VendorRefund) {
    await runRowAction(item.id, `refund:${refund.id}`, "Ürün teslim alındı olarak işaretlenemedi", async () => {
      await mutateJson(`/vendor/refunds/${refund.id}/received`, "POST");
      await load();
    });
  }

  async function runConfirmed() {
    if (!confirmAction) return;
    const pending = confirmAction;
    setConfirmBusy(true);
    try {
      if (pending.kind === "cancel") await updateStatus(pending.item, "cancelled", "Sipariş kalemi iptal edilemedi");
      else if (pending.kind === "reject") await decideRefund(pending.item, pending.refund, "reject");
      else await markReceived(pending.item, pending.refund);
    } finally {
      setConfirmBusy(false);
      setConfirmAction(null);
    }
  }

  const confirmText = confirmAction ? confirmCopy(confirmAction) : null;
  if (initialLoadFailed) {
    return <VendorLoadFailure onRetry={() => {
      setInitialLoadFailed(false);
      void load().catch(() => setInitialLoadFailed(true));
    }} />;
  }

  return (
    <div>
      {items !== null && loadError && (
        <div className="alert alert-er" role="alert" style={{ marginBottom: 16 }}>
          <i className="fas fa-exclamation-circle" />
          <span>{loadError}</span>
          <button type="button" className="btn btn-sm btn-sec" style={{ marginLeft: "auto" }} onClick={() => void load()}>
            Tekrar Dene
          </button>
        </div>
      )}
      {(overdueCount > 0 || warningCount > 0) && (
        <div className={`alert ${overdueCount > 0 ? "alert-er" : "alert-wa"}`} style={{ marginBottom: 16 }}>
          <i className="fas fa-clock" />
          <span>
            {overdueCount > 0
              ? `${overdueCount} sipariş gecikti — en kısa sürede hazırlayıp kargolayın.`
              : `${warningCount} sipariş süre aşımına yaklaşıyor.`}
          </span>
          <button
            className="btn btn-sm btn-sec"
            style={{ marginLeft: "auto" }}
            type="button"
            onClick={() => {
              setOverdueOnly(true);
              setFilter("Tümü");
            }}
          >
            Gecikenleri göster
          </button>
        </div>
      )}
      <div className="alert alert-wa" style={{ marginBottom: 16 }}>
        <i className="fas fa-truck" />
        <span>{DELIVERY_RULE_TEXT}</span>
      </div>
      <div className="stats-grid">
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-shopping-bag" /> Toplam</div>
          <div className="sc-val">{stats.total}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-clock" /> Beklemede</div>
          <div className="sc-val" style={{ color: stats.pending > 0 ? "var(--wa)" : undefined }}>{stats.pending}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-box" /> Hazırlanıyor</div>
          <div className="sc-val" style={{ color: stats.processing > 0 ? "var(--in)" : undefined }}>{stats.processing}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-truck" /> Kargoda</div>
          <div className="sc-val" style={{ color: "var(--pu)" }}>{stats.shipped}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-circle-check" /> Teslim Edildi</div>
          <div className="sc-val" style={{ color: "var(--ok)" }}>{stats.delivered}</div>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Siparişlerim</h3>
        </div>
        <div className="card-body" style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", paddingBottom: 0 }}>
          <input
            className="fi"
            style={{ maxWidth: 280 }}
            placeholder="Sipariş no, ürün veya müşteri ara…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="row4" style={{ gap: 6 }}>
            {FILTERS.map((f) => (
              <button
                key={f}
                className={`btn btn-sm ${filter === f ? "btn-pr" : "btn-sec"}`}
                onClick={() => setFilter(f)}
                type="button"
              >
                {f === "Tümü" ? "Tümü" : (STATUS_LABEL[f] ?? f)} ({f === "Tümü" ? stats.total : (stats[f] ?? 0)})
              </button>
            ))}
          </div>
          <button
            className={`btn btn-sm ${overdueOnly ? "btn-pr" : "btn-sec"}`}
            onClick={() => setOverdueOnly((v) => !v)}
            type="button"
            title="Sadece aksiyon bekleyen/geciken siparişler"
          >
            <i className="fas fa-triangle-exclamation" /> Geciken{overdueCount + warningCount > 0 ? ` (${overdueCount + warningCount})` : ""}
          </button>
        </div>

        {items === null ? (
          loadError ? (
            <div className="card-body">
              <div className="alert alert-er" role="alert">
                <i className="fas fa-exclamation-circle" /> {loadError}
                <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
                  Tekrar Dene
                </button>
              </div>
            </div>
          ) : (
            <div className="card-body">Yükleniyor...</div>
          )
        ) : items.length === 0 ? (
          <div className="empty">
            <i className="fas fa-shopping-bag" />
            <p>Henüz ödemesi tamamlanmış bir sipariş yok.</p>
          </div>
        ) : filtered && filtered.length === 0 ? (
          <div className="empty">
            <i className="fas fa-shopping-bag" />
            <p>Bu filtreye uyan bir sipariş yok.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="panel-records">
              <thead>
                <tr>
                  <th>Sipariş No</th>
                  <th>Ürün</th>
                  <th>Adet</th>
                  <th>Tutar</th>
                  <th>Durum</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {paged?.map((item) => {
                const action = NEXT_ACTION[item.vendorStatus];
                const refund = refunds.find((r) => r.orderItemId === item.id);
                const itemBusy = busyKeys.has(`item:${item.id}`);
                const refundBusy = refund ? busyKeys.has(`refund:${refund.id}`) : false;
                const address = item.shippingAddress;
                return (
                  <Fragment key={item.id}>
                    <tr>
                      <td data-label="Sipariş No">{item.orderNumber}{item.canViewBilling && <InvoiceRecipient id={item.id}/>}</td>
                      <td data-label="Ürün">
                        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                          {item.productImageUrl ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img
                              src={item.productImageUrl}
                              alt=""
                              style={{ width: 44, height: 44, objectFit: "cover", borderRadius: 6, flexShrink: 0 }}
                            />
                          ) : (
                            <div style={{ width: 44, height: 44, borderRadius: 6, background: "var(--s2)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                              <i className="fas fa-image" style={{ color: "var(--tx3)", fontSize: 14 }} />
                            </div>
                          )}
                          <div>
                            <div>{item.productNameSnapshot}</div>
                            {/* bkz. satın alma denetimi PF-12: satın alma anındaki etiket, yoksa canlı varyant. */}
                            {(item.variantLabel || item.variantSize || item.variantColor) && (
                              <div style={{ fontSize: "0.78rem", color: "var(--tx2)" }}>
                                {item.variantLabel || [item.variantColor, item.variantSize].filter(Boolean).join(" / ")}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>
                      <td data-label="Adet">{item.quantity}</td>
                      <td data-label="Tutar">{Number(item.total).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺</td>
                      <td data-label="Durum">
                        <span className={`st st-${STATUS_CLASS[item.vendorStatus] ?? "muted"}`}>{STATUS_LABEL[item.vendorStatus] ?? item.vendorStatus}</span>
                        <div style={{ fontSize: 11, color: "var(--tx3)", marginTop: 4 }}>{ageLabel(item.orderCreatedAt)}</div>
                        {item.shipByDeadline && (item.vendorStatus === "pending" || item.vendorStatus === "processing") && (
                          <div style={{ fontSize: 11, color: "var(--tx2)", marginTop: 2 }} title="Ödemeden itibaren 48 iş saati (hafta sonu ve resmi tatiller hariç). Geçerse ürün tutarının %25'i ceza olarak hakedişten düşülür.">
                            Son kargolama: {new Date(item.shipByDeadline).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" })}
                          </div>
                        )}
                        {item.vendorStatus === "shipped" && (
                          <div
                            style={{ fontSize: 11, color: "var(--tx2)", marginTop: 2 }}
                            title={DELIVERY_RULE_TEXT}
                          >
                            {item.deliveryMode === "ptt"
                              ? "PTT teslim ettiğinde otomatik işaretlenir"
                              : item.autoDeliveryAt
                                ? `Müşteri onaylar ya da ${new Date(item.autoDeliveryAt).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" })} tarihinde otomatik teslim sayılır`
                                : "Müşteri onaylar ya da kargoya verilişten 10 gün sonra otomatik teslim sayılır"}
                          </div>
                        )}
                        {item.latePenaltyAmount && (
                          <div style={{ marginTop: 2 }}>
                            <span className="st st-danger">
                              <i className="fas fa-gavel" /> Geç kargo cezası {Number(item.latePenaltyAmount).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺
                            </span>
                          </div>
                        )}
                        {orderUrgency(item) !== "ok" && (
                          <div style={{ marginTop: 2 }}>
                            <span className={`st ${orderUrgency(item) === "overdue" ? "st-danger" : "st-warn"}`}>
                              <i className="fas fa-clock" /> {orderUrgency(item) === "overdue" ? "Gecikti" : "Yaklaşıyor"}
                            </span>
                          </div>
                        )}
                        {refund && (
                          <div style={{ marginTop: 4 }}>
                            <span className={`st st-${refundStatusBadge(refund.status).cls}`}>
                              {(refund.source === "vendor_cancel" || refund.source === "customer_cancel" || refund.source === "admin") && refund.status === "item_received"
                                ? "İptal: Para İadesi Bekleniyor"
                                : refundStatusBadge(refund.status).label}
                            </span>
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: "right" }}>
                        <button
                          className="btn btn-sec btn-sm"
                          onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                        >
                          {expandedId === item.id ? "Gizle" : "Detay"}
                        </button>
                        {action && (
                          <button className="btn btn-sec btn-sm" style={{ marginLeft: 6 }} disabled={itemBusy} onClick={() => advance(item)}>
                            {action.label}
                          </button>
                        )}
                        {/* bkz. mağaza UI denetimi VU-6: stoğu biten/hasarlı ödenmiş kalem
                            için satıcının iptal yolu yoktu; API pending/processing -> cancelled
                            geçişine ve iade yükümlülüğüne zaten izin veriyor. */}
                        {OPEN_ITEM_STATUSES.includes(item.vendorStatus) && (
                          <button
                            className="btn btn-sec btn-sm"
                            style={{ marginLeft: 6, color: "var(--er)" }}
                            disabled={itemBusy}
                            onClick={() => setConfirmAction({ kind: "cancel", item })}
                          >
                            İptal Et
                          </button>
                        )}
                        {rowErrors[item.id] && (
                          <div role="alert" style={{ color: "var(--er)", fontSize: 12, marginTop: 6 }}>
                            {rowErrors[item.id]}
                          </div>
                        )}
                      </td>
                    </tr>
                    {expandedId === item.id && (
                      <tr>
                        <td colSpan={6}>
                          <div className="row2" style={{ fontSize: "0.85rem", padding: "8px 0" }}>
                            <div>
                              <strong>Teslimat Adresi</strong>
                              {address ? (
                                <p style={{ marginTop: 4 }}>
                                  {[address.fullName, address.phone].filter(Boolean).join(" — ")}
                                  <br />
                                  {[address.addressLine, [address.district, address.city].filter(Boolean).join("/")].filter(Boolean).join(", ")}
                                  {address.zipCode ? ` (${address.zipCode})` : ""}
                                </p>
                              ) : (
                                <p style={{ marginTop: 4, color: "var(--tx3)" }}>
                                  Bu kalem tamamlandığı için müşterinin teslimat bilgileri artık gösterilmiyor.
                                </p>
                              )}
                            </div>
                            <div>
                              {item.customerEmail && (
                                <>
                                  <strong>Müşteri</strong>
                                  <p style={{ marginTop: 4 }}>{item.customerEmail}</p>
                                </>
                              )}
                              {item.orderNote && (
                                <>
                                  <strong>Sipariş Notu</strong>
                                  <p style={{ marginTop: 4 }}>{item.orderNote}</p>
                                </>
                              )}
                              {item.trackingCarrier && (
                                <>
                                  <strong>Kargo</strong>
                                  <p style={{ marginTop: 4 }}>
                                    {item.trackingCarrier} — {item.trackingNumber}
                                    {item.shipmentId && (
                                      <span style={{ color: "var(--tx3)" }}> (Gönderi #{item.shipmentId})</span>
                                    )}
                                  </p>
                                </>
                              )}
                            </div>
                          </div>

                          {item.shipmentId && (
                            <div style={{ borderTop: "1px solid var(--bd)", marginTop: 10, paddingTop: 12, fontSize: "0.85rem" }}>
                              <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                                <div>
                                  <strong>PTT Kargo Entegrasyonu</strong>
                                  <p style={{ marginTop: 4, color: "var(--tx2)" }}>
                                    {PTT_STATUS_LABEL[item.shipmentProviderStatus ?? "not_registered"]}
                                    {item.shipmentProviderReference ? ` · Referans: ${item.shipmentProviderReference}` : ""}
                                    {item.trackingNumber ? ` · Barkod: ${item.trackingNumber}` : ""}
                                  </p>
                                </div>
                                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                  {/* bkz. mağaza UI denetimi VU-8: kargolanmış/teslim edilmiş/iptal
                                      edilmiş kalemlerde PTT kaydı mevcut takibi PTT barkoduyla ezerdi. */}
                                  {OPEN_ITEM_STATUSES.includes(item.vendorStatus) &&
                                    (!item.shipmentProviderStatus || ["not_registered", "registration_failed"].includes(item.shipmentProviderStatus)) && (
                                    <button
                                      type="button"
                                      className="btn btn-pr btn-sm"
                                      disabled={itemBusy}
                                      onClick={() => {
                                        setPttDraftId(pttDraftId === item.id ? null : item.id);
                                        setPttMessage(null);
                                        setPttWeight("");
                                        setPttWidth("");
                                        setPttLength("");
                                        setPttHeight("");
                                      }}
                                    >
                                      PTT Barkodu Oluştur
                                    </button>
                                  )}
                                  {item.shipmentProvider === "ptt" && item.shipmentProviderStatus !== "not_registered" && (
                                    <button type="button" className="btn btn-sec btn-sm" disabled={itemBusy} onClick={() => refreshPtt(item)}>
                                      PTT Takibini Yenile
                                    </button>
                                  )}
                                </div>
                              </div>
                              {pttDraftId === item.id && (
                                <div style={{ marginTop: 10, padding: 12, background: "var(--s2)", borderRadius: 8 }}>
                                  <p style={{ marginBottom: 8, color: "var(--tx2)" }}>
                                    Üründe ağırlık kayıtlıysa alanları boş bırakabilirsiniz. Paketlenmiş gerçek ölçüler farklıysa gram ve santimetre olarak girin.
                                  </p>
                                  <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                                    <input className="fi" style={{ maxWidth: 150 }} inputMode="numeric" placeholder="Ağırlık (gram)" value={pttWeight} onChange={(e) => setPttWeight(e.target.value)} />
                                    <input className="fi" style={{ maxWidth: 110 }} inputMode="decimal" placeholder="En (cm)" value={pttWidth} onChange={(e) => setPttWidth(e.target.value)} />
                                    <input className="fi" style={{ maxWidth: 110 }} inputMode="decimal" placeholder="Boy (cm)" value={pttLength} onChange={(e) => setPttLength(e.target.value)} />
                                    <input className="fi" style={{ maxWidth: 130 }} inputMode="decimal" placeholder="Yükseklik (cm)" value={pttHeight} onChange={(e) => setPttHeight(e.target.value)} />
                                    <button type="button" className="btn btn-pr btn-sm" disabled={itemBusy} onClick={() => registerWithPtt(item)}>
                                      {itemBusy ? "Oluşturuluyor..." : "Kaydı Onayla"}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {item.shipmentProviderLastError && (
                                <p style={{ color: "var(--er)", marginTop: 8 }}>{item.shipmentProviderLastError}</p>
                              )}
                              {item.shipmentProviderEvents?.length > 0 && (
                                <p style={{ color: "var(--tx2)", marginTop: 8 }}>
                                  Son hareket: {item.shipmentProviderEvents.at(-1)?.description}
                                  {item.shipmentProviderEvents.at(-1)?.location ? ` · ${item.shipmentProviderEvents.at(-1)?.location}` : ""}
                                </p>
                              )}
                              {pttMessage?.itemId === item.id && (
                                <p role={pttMessage.error ? "alert" : undefined} style={{ marginTop: 8, color: pttMessage.error ? "var(--er)" : undefined }}>
                                  {pttMessage.text}
                                </p>
                              )}
                            </div>
                          )}

                          {refund && (
                            <div style={{ borderTop: "1px solid #eee", marginTop: 8, paddingTop: 8, fontSize: "0.85rem" }}>
                              <strong>İade Talebi:</strong> {refund.reason}
                              {refund.photos.length > 0 && (
                                <div style={{ display: "flex", gap: 6, marginTop: 6, flexWrap: "wrap" }}>
                                  {refund.photos.map((p) => (
                                    <a key={p} href={p} target="_blank" rel="noreferrer">
                                      {/* Dinamik satıcı upload URL'idir. */}
                                      {/* eslint-disable-next-line @next/next/no-img-element */}
                                      <img src={p} alt="İade fotoğrafı" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6 }} />
                                    </a>
                                  ))}
                                </div>
                              )}

                              {refund.status === "pending" && (
                                <div style={{ marginTop: 8 }}>
                                  <textarea
                                    className="fi"
                                    rows={2}
                                    placeholder="Müşteriye not (opsiyonel)..."
                                    maxLength={500}
                                    value={refundNotes[refund.id] ?? ""}
                                    onChange={(e) => setRefundNotes((prev) => ({ ...prev, [refund.id]: e.target.value }))}
                                  />
                                  <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                                    <button className="btn btn-pr btn-sm" disabled={refundBusy} onClick={() => decideRefund(item, refund, "approve")}>
                                      İadeyi Onayla
                                    </button>
                                    <button className="btn btn-sec btn-sm" disabled={refundBusy} onClick={() => setConfirmAction({ kind: "reject", item, refund })}>
                                      Reddet
                                    </button>
                                  </div>
                                </div>
                              )}

                              {refund.status === "approved" && (
                                <p style={{ marginTop: 8 }}>
                                  {refund.returnTrackingNumber ? (
                                    <>
                                      Müşteri kargoladı: <strong>{refund.returnTrackingCarrier} — {refund.returnTrackingNumber}</strong>
                                      <br />
                                      <button className="btn btn-pr btn-sm" style={{ marginTop: 6 }} disabled={refundBusy} onClick={() => markReceived(item, refund)}>
                                        Ürünü Teslim Aldım
                                      </button>
                                    </>
                                  ) : (
                                    "Müşterinin ürünü kargolayıp takip kodu girmesi bekleniyor."
                                  )}
                                  {!refund.returnTrackingNumber && (
                                    <>
                                      <br />
                                      <button
                                        className="btn btn-sec btn-sm"
                                        style={{ marginTop: 6 }}
                                        disabled={refundBusy}
                                        onClick={() => setConfirmAction({ kind: "receivedWithoutTracking", item, refund })}
                                      >
                                        Ürünü Yine de Teslim Aldım
                                      </button>
                                    </>
                                  )}
                                </p>
                              )}

                              {refund.status === "item_received" && (
                                <p style={{ marginTop: 8 }}>
                                  {refund.source === "vendor_cancel"
                                    ? "Kalemi iptal ettiniz; müşteriye para iadesi admin onayıyla yapılacak."
                                    : refund.source === "customer_cancel"
                                      ? "Müşteri kalemi kargodan önce iptal etti; ürünü kargolamayın. Para iadesi admin onayıyla yapılacak."
                                      : refund.source === "admin"
                                        ? "Kalem yönetici tarafından iptal edildi; ürünü kargolamayın."
                                        : "Ürün teslim alındı, admin para iadesini bekliyor."}
                                </p>
                              )}
                              {refund.status === "refunded" && <p style={{ marginTop: 8 }}>Müşteriye para iadesi tamamlandı.</p>}
                              {refund.vendorNote && (
                                <p style={{ marginTop: 8 }}>
                                  <strong>Notunuz:</strong> {refund.vendorNote}
                                </p>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                    {shippingDraftId === item.id && (
                      <tr>
                        <td colSpan={6}>
                          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", padding: "8px 0" }}>
                            <div>
                              <label style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>Kargo Firması</label>
                              <select className="fi" value={carrier} onChange={(e) => setCarrier(e.target.value)}>
                                {CARRIER_OPTIONS.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            </div>
                            {carrier === "Diğer" && (
                              <div>
                                <label style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>Firma Adı</label>
                                <input className="fi" maxLength={60} value={customCarrier} onChange={(e) => setCustomCarrier(e.target.value)} />
                              </div>
                            )}
                            <div>
                              <label style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>Takip Numarası</label>
                              <input className="fi" maxLength={100} value={trackingNumber} onChange={(e) => setTrackingNumber(e.target.value)} />
                            </div>
                            <button
                              className="btn btn-pr btn-sm"
                              disabled={itemBusy || !trackingNumber.trim() || (carrier === "Diğer" && !customCarrier.trim())}
                              onClick={() => confirmShipping(item)}
                            >
                              {itemBusy ? "Kaydediliyor..." : "Kargoya Verildi Olarak Kaydet"}
                            </button>
                            <button className="btn btn-sec btn-sm" onClick={() => setShippingDraftId(null)}>
                              Vazgeç
                            </button>
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
                })}
              </tbody>
            </table>
          </div>
        )}

        {pageCount > 1 && (
          <div className="pagination">
            <button
              className="btn btn-sec btn-sm"
              aria-label="Önceki sayfa"
              disabled={currentPage === 1}
              onClick={() => setPage(Math.max(1, currentPage - 1))}
            >
              <i className="fas fa-chevron-left" />
            </button>
            <span style={{ fontSize: "0.85rem", color: "var(--tx2)", padding: "0 8px", display: "flex", alignItems: "center" }}>
              Sayfa {currentPage} / {pageCount}
            </span>
            <button
              className="btn btn-sec btn-sm"
              aria-label="Sonraki sayfa"
              disabled={currentPage === pageCount}
              onClick={() => setPage(Math.min(pageCount, currentPage + 1))}
            >
              <i className="fas fa-chevron-right" />
            </button>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmText !== null}
        title={confirmText?.title ?? ""}
        confirmLabel={confirmText?.confirmLabel ?? "Onayla"}
        danger={confirmText?.danger ?? false}
        busy={confirmBusy}
        onConfirm={() => void runConfirmed()}
        onClose={() => setConfirmAction(null)}
      >
        {confirmAction && (
          <p style={{ marginBottom: 8, fontWeight: 600, color: "var(--tx)" }}>
            #{confirmAction.item.orderNumber} · {confirmAction.item.productNameSnapshot}
          </p>
        )}
        <p>{confirmText?.body}</p>
      </ConfirmDialog>
    </div>
  );
}

function InvoiceRecipient({id}:{id:number}){
  const [text,setText]=useState("");
  async function load(){
    if(text){setText("");return;}
    try {
      const a=await fetchJson<{company?:{name:string;taxOffice:string;taxNumber:string};fullName:string;city:string;district:string;addressLine:string;email?:string;zipCode?:string}>("/vendor/orders/"+id+"/billing");
      setText([a.company?.name??a.fullName,a.company?.taxOffice,a.company?.taxNumber,a.addressLine,a.district,a.city,a.zipCode,a.email].filter(Boolean).join(" · "));
    }catch{setText("Alıcı bilgileri yüklenemedi.");}
  }
  return <div><button type="button" className="btn btn-secondary" aria-expanded={!!text} onClick={load}>{text?"Gizle":"Fatura alıcısı"}</button>{text&&<p>{text}</p>}</div>
}
