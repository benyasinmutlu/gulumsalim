"use client";

import VendorLoadFailure from "../vendor-load-failure";

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorOrderCounts, VendorOrderFilter, VendorOrderItem, VendorOrderListResponse, VendorRefund } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import ConfirmDialog from "../confirm-dialog";
import { refundStatusBadge } from "../refund-status";
import { useUnreadSummary } from "../unread-summary-context";
import { VENDOR_ORDER_FILTERS } from "./order-filters";

// bkz. kullanıcı isteği: "100 tane sipariş olduğunda kafası karışmasın" -
// durum filtresi + arama + sayfalama. Satıcı denetimi (2026-12-22): liste
// artık sunucu tarafında süzülür ve sayfalanır; bir satırda işlem yapılınca
// yalnız o satır (ve sayılar) yeniden çekilir, liste baştan yüklenmez.
const PAGE_SIZE = 15;

const FILTER_LABEL: Record<VendorOrderFilter, string> = {
  all: "Tümü",
  open: "Gönderim bekleyen",
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim Edildi",
  cancelled: "İptal",
  refunded: "İade Edildi",
  refund_requests: "İade talepleri",
  overdue: "Geciken",
};

function filterCount(filter: VendorOrderFilter, counts: VendorOrderCounts | null): number | null {
  if (!counts) return null;
  switch (filter) {
    case "all":
      return counts.all;
    case "refund_requests":
      return counts.refundRequests;
    case "overdue":
      return counts.overdue + counts.warning;
    default:
      return counts[filter];
  }
}

const CARRIER_OPTIONS = ["Yurtiçi Kargo", "Aras Kargo", "MNG Kargo", "PTT Kargo", "Sürat Kargo", "UPS", "DHL", "FedEx", "Diğer"];
const PTT_CARRIER = "PTT Kargo";

function isPttCarrier(carrier: string): boolean {
  return carrier.toLocaleLowerCase("tr-TR").includes("ptt");
}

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

const LATE_PENALTY_RULE_TEXT =
  "Ödemeden itibaren 48 iş saati (hafta sonu ve resmi tatiller hariç). Geçerse satış değerinin (ürün tutarı - kampanya payınız) %25'i ceza olarak hakedişten düşülür.";

// bkz. mağaza UI denetimi VU-6/VU-8: API yalnızca henüz kargolanmamış
// kalemlerin iptaline ve PTT kaydına izin verir.
const OPEN_ITEM_STATUSES: VendorOrderItem["vendorStatus"][] = ["pending", "processing"];

// bkz. mağaza UI denetimi VU-7: geri alınamayan işlemler onay penceresinden geçer.
type PendingConfirm =
  | { kind: "cancel"; item: VendorOrderItem }
  | { kind: "reject"; item: VendorOrderItem; refund: VendorRefund }
  | { kind: "receivedWithoutTracking"; item: VendorOrderItem; refund: VendorRefund };

function hasLivePttRegistration(item: VendorOrderItem): boolean {
  return Boolean(item.inPttPackage) && item.shipmentProvider === "ptt" && item.shipmentProviderStatus === "registered";
}

// PTT kaydı (ön kayıt ya da sonucu doğrulanan kayıt) olan paket kalemini başka
// kargoyla göndermek "PTT kaydınız silinecek" onayı ister (API ile aynı kural).
function pttReleaseNeedsAck(item: VendorOrderItem): boolean {
  return Boolean(item.inPttPackage)
    && item.shipmentProvider === "ptt"
    && ["registered", "registering", "registration_pending"].includes(item.shipmentProviderStatus ?? "")
    && !pttAccepted(item);
}

function pttAccepted(item: VendorOrderItem): boolean {
  return Boolean(item.inPttPackage)
    && item.shipmentProvider === "ptt"
    && (item.shipmentProviderStatus === "tracking" || item.shipmentProviderStatus === "delivered" || (item.shipmentProviderEvents?.length ?? 0) > 0);
}

function confirmCopy(pending: PendingConfirm): { title: string; body: string; confirmLabel: string; danger: boolean } {
  switch (pending.kind) {
    case "cancel":
      return {
        title: "Sipariş kalemi iptal edilsin mi?",
        body: "Bu siparişin ödemesi alınmış olduğu için iptal ettiğinizde müşteriye para iadesi süreci başlatılır (iade, yönetici onayıyla tamamlanır) ve ürünün stoğu geri yüklenir. Bu işlem geri alınamaz."
          + (hasLivePttRegistration(pending.item)
            ? " Bu ürün PTT kaydınızda: paketteki son ürünse PTT kaydınız silinecek. Paketi PTT'ye teslim ettiyseniz iptal etmeyin."
            : ""),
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
  registration_pending: "PTT sonucu doğrulanıyor (en geç 2 saat). Beklemek istemezseniz ürünü başka bir kargo firmasıyla gönderebilirsiniz.",
  registered: "PTT kaydı hazır - paketi PTT'ye teslim etmeniz bekleniyor",
  registration_failed: "PTT kaydı başarısız",
  tracking: "PTT tarafından taşınıyor",
  delivered: "PTT teslim etti",
  cancelled: "PTT kaydı iptal edildi",
};

function hoursSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 36e5;
}
function orderUrgency(item: VendorOrderItem): "overdue" | "warning" | "ok" {
  if (!OPEN_ITEM_STATUSES.includes(item.vendorStatus)) return "ok";
  // Geç kargo cezası: ödemeden itibaren 48 iş saati (hafta sonu/resmi tatil
  // hariç). Sunucunun hesapladığı son tarih varsa ona göre uyarılır.
  if (item.shipByDeadline) {
    const left = (new Date(item.shipByDeadline).getTime() - Date.now()) / 36e5;
    if (left <= 0) return "overdue";
    if (left <= 12) return "warning";
    return "ok";
  }
  const h = hoursSince(item.orderCreatedAt);
  const sla = item.vendorStatus === "pending" ? { warn: 12, over: 24 } : { warn: 24, over: 48 };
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
function formatIstanbul(iso: string): string {
  return new Date(iso).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul", dateStyle: "short", timeStyle: "short" });
}
function money(value: string): string {
  return `${Number(value).toLocaleString("tr-TR", { minimumFractionDigits: 2 })} ₺`;
}

interface ShippingDraft {
  itemId: number;
  carrier: string;
  customCarrier: string;
  trackingNumber: string;
  // "PTT kaydınız silinecek" onayı (PTT ön kaydı olan kalemi başka kargoyla gönderirken).
  pttReleaseAck: boolean;
  // Kargo bilgisi düzeltme modu (kargodaki kalem, I1).
  correction: boolean;
  // API onay istediyse (409 ptt_release_confirmation_required) onay kutusu her durumda gösterilir.
  ackRequired?: boolean;
}

interface PttDraft {
  itemId: number;
  weight: string;
  width: string;
  length: string;
  height: string;
  itemIds: number[];
  error: string | null;
}

function draftCarrier(draft: ShippingDraft): string {
  return draft.carrier === "Diğer" ? draft.customCarrier.trim() : draft.carrier;
}

function initialCarrierFields(carrier: string | null): { carrier: string; customCarrier: string } {
  if (!carrier) return { carrier: CARRIER_OPTIONS[0]!, customCarrier: "" };
  if (CARRIER_OPTIONS.includes(carrier)) return { carrier, customCarrier: "" };
  if (isPttCarrier(carrier)) return { carrier: PTT_CARRIER, customCarrier: "" };
  return { carrier: "Diğer", customCarrier: carrier };
}

export default function OrdersTable({ initialFilter = "all", initialSearch = "" }: { initialFilter?: VendorOrderFilter; initialSearch?: string }) {
  const { refresh: refreshUnread } = useUnreadSummary();
  const [data, setData] = useState<VendorOrderListResponse | null>(null);
  // bkz. mağaza UI denetimi VU-5: tek bir busyId, B satırında işlem başlayınca
  // A satırının isteği sürerken butonlarını yeniden açıyordu.
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [rowErrors, setRowErrors] = useState<Record<number, string>>({});
  const [confirmAction, setConfirmAction] = useState<PendingConfirm | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [shippingDraft, setShippingDraft] = useState<ShippingDraft | null>(null);
  const [pttDraft, setPttDraft] = useState<PttDraft | null>(null);
  const [pttMessage, setPttMessage] = useState<{ itemId: number; text: string; error: boolean } | null>(null);
  // bkz. mağaza UI denetimi VU-24: not taslağı iade id'sine bağlı - A iadesine
  // yazılan not B iadesi açıldığında oraya taşınıp gönderilmesin.
  const [refundNotes, setRefundNotes] = useState<Record<number, string>>({});
  const [searchInput, setSearchInput] = useState(initialSearch);
  const [search, setSearch] = useState(initialSearch);
  const [filter, setFilter] = useState<VendorOrderFilter>(initialFilter);
  const [page, setPage] = useState(1);
  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  const requestSeq = useRef(0);
  const hasLoaded = useRef(false);
  const appliedSearch = useRef(initialSearch);

  // bkz. mağaza UI denetimi VU-5: ilk yükleme hata verirse sayfa sonsuza dek
  // "Yükleniyor..." kalıyordu; artık hata mesajı + "Tekrar Dene" gösterilir.
  const load = useCallback(async () => {
    const seq = ++requestSeq.current;
    setLoading(true);
    const params = new URLSearchParams({ status: filter, page: String(page), pageSize: String(PAGE_SIZE) });
    if (search) params.set("search", search);
    try {
      const response = await fetchJson<VendorOrderListResponse>(`/vendor/orders?${params.toString()}`);
      if (seq !== requestSeq.current) return;
      hasLoaded.current = true;
      setData(response);
      if (response.page !== page) setPage(response.page);
      setLoadError(null);
      setInitialLoadFailed(false);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      setLoadError(handleVendorApiError(err, "Siparişler yüklenemedi"));
      if (!hasLoaded.current) setInitialLoadFailed(true);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [filter, page, search]);

  useEffect(() => {
    void load();
  }, [load]);

  // Arama yazarken her tuşta istek atılmasın.
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchInput.trim();
      if (next === appliedSearch.current) return;
      appliedSearch.current = next;
      setSearch(next);
      setPage(1);
    }, 350);
    return () => clearTimeout(timer);
  }, [searchInput]);

  function changeFilter(next: VendorOrderFilter) {
    setFilter(next);
    setPage(1);
    setExpandedId(null);
  }

  // Satır(lar)ı yerinde günceller; sayılar ayrıca çekilir. Kalem artık
  // satıcıya ait değilse/görünmüyorsa (404) listeden düşer.
  async function refreshRows(ids: number[]) {
    const unique = [...new Set(ids)];
    const [rows, counts] = await Promise.all([
      Promise.all(unique.map((id) => fetchJson<VendorOrderItem>(`/vendor/orders/${id}`).catch((err) => {
        if (err instanceof ClientApiError && err.status === 404) return null;
        throw err;
      }))),
      fetchJson<VendorOrderCounts>("/vendor/orders/summary").catch(() => null),
    ]);
    setData((current) => {
      if (!current) return current;
      const byId = new Map(unique.map((id, index) => [id, rows[index]]));
      return {
        ...current,
        counts: counts ?? current.counts,
        items: current.items
          .map((item) => (byId.has(item.id) ? byId.get(item.id) ?? null : item))
          .filter((item): item is VendorOrderItem => item !== null),
      };
    });
    refreshUnread();
  }

  function siblingIds(item: VendorOrderItem): number[] {
    if (!item.shipmentId || !data) return [item.id];
    return data.items.filter((row) => row.shipmentId === item.shipmentId).map((row) => row.id);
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

  async function updateStatus(item: VendorOrderItem, status: string, fallback: string) {
    await runRowAction(item.id, `item:${item.id}`, fallback, async () => {
      await mutateJson(`/vendor/orders/${item.id}`, "PATCH", { status });
      // PTT ön kaydı silinmiş olabilir: aynı gönderinin satırları da tazelenir.
      await refreshRows(siblingIds(item));
    });
  }

  function openShippingForm(item: VendorOrderItem, correction = false) {
    setRowError(item.id, null);
    // bkz. satıcı denetimi I2: PTT kaydı olan kalemde "PTT Kargo" + barkod ön
    // seçilir; eskiden varsayılan "Yurtiçi Kargo" boş numarayla kaydedilip PTT
    // ön kaydını sessizce sildiriyordu.
    if (!correction && item.pttBarcode) {
      setShippingDraft({ itemId: item.id, carrier: PTT_CARRIER, customCarrier: "", trackingNumber: item.pttBarcode, pttReleaseAck: false, correction });
      return;
    }
    const fields = initialCarrierFields(item.trackingCarrier);
    setShippingDraft({ itemId: item.id, ...fields, trackingNumber: item.trackingNumber ?? "", pttReleaseAck: false, correction });
  }

  async function advance(item: VendorOrderItem) {
    const action = NEXT_ACTION[item.vendorStatus];
    if (!action) return;
    // bkz. kullanıcı isteği: "satıcı takip kodunu sisteme girecek" -
    // "shipped"e geçerken önce kargo bilgisi formu açılır.
    if (action.next === "shipped") {
      openShippingForm(item);
      return;
    }
    await updateStatus(item, action.next, "Sipariş durumu güncellenemedi");
  }

  async function submitShipping(item: VendorOrderItem) {
    if (!shippingDraft || shippingDraft.itemId !== item.id) return;
    const resolvedCarrier = draftCarrier(shippingDraft);
    const number = shippingDraft.trackingNumber.trim();
    if (!resolvedCarrier || !number) return;
    if (shippingDraft.correction) {
      await runRowAction(item.id, `item:${item.id}`, "Kargo bilgisi düzeltilemedi", async () => {
        await mutateJson(`/vendor/orders/${item.id}/tracking`, "PATCH", { trackingCarrier: resolvedCarrier, trackingNumber: number });
        setShippingDraft(null);
        await refreshRows([item.id]);
      });
      return;
    }
    setBusy(`item:${item.id}`, true);
    setRowError(item.id, null);
    try {
      await mutateJson(`/vendor/orders/${item.id}`, "PATCH", {
        status: "shipped",
        trackingCarrier: resolvedCarrier,
        trackingNumber: number,
        ...(shippingDraft.pttReleaseAck ? { confirmPttRelease: true } : {}),
      });
      setShippingDraft(null);
      await refreshRows(siblingIds(item));
    } catch (err) {
      if (err instanceof ClientApiError && err.code === "ptt_release_confirmation_required") {
        setShippingDraft((current) => (current && current.itemId === item.id ? { ...current, ackRequired: true, pttReleaseAck: false } : current));
      }
      setRowError(item.id, handleVendorApiError(err, "Kargo bilgisi kaydedilemedi"));
    } finally {
      setBusy(`item:${item.id}`, false);
    }
  }

  function openPttForm(item: VendorOrderItem) {
    if (pttDraft?.itemId === item.id) {
      setPttDraft(null);
      return;
    }
    setPttMessage(null);
    const openSiblings = (item.shipmentItems ?? []).filter((row) => OPEN_ITEM_STATUSES.includes(row.vendorStatus)).map((row) => row.id);
    setPttDraft({ itemId: item.id, weight: "", width: "", length: "", height: "", itemIds: openSiblings.length > 0 ? openSiblings : [item.id], error: null });
  }

  async function registerWithPtt(item: VendorOrderItem) {
    if (!item.shipmentId || !pttDraft || pttDraft.itemId !== item.id) return;
    // bkz. satıcı denetimi: ölçüler ağırlıksız girilirse sessizce atılıyordu.
    const weight = pttDraft.weight.trim() ? Number(pttDraft.weight.replace(",", ".")) : null;
    const dims = [pttDraft.width, pttDraft.length, pttDraft.height].map((value) => (value.trim() ? Number(value.replace(",", ".")) : null));
    const filledDims = dims.filter((value) => value !== null);
    let error: string | null = null;
    if (pttDraft.itemIds.length === 0) error = "PTT paketine en az bir ürün seçin.";
    else if (weight !== null && !(weight > 0)) error = "Ağırlığı gram olarak sıfırdan büyük bir sayı girin.";
    else if (filledDims.some((value) => !(value! > 0))) error = "Ölçüleri santimetre olarak sıfırdan büyük sayılarla girin.";
    else if (filledDims.length > 0 && filledDims.length < 3) error = "Paket ölçüsü girecekseniz en, boy ve yüksekliği birlikte girin.";
    else if (filledDims.length > 0 && weight === null) error = "Paket ölçüsü girdiyseniz paketin ağırlığını da (gram) girin.";
    if (error) {
      setPttDraft({ ...pttDraft, error });
      return;
    }
    const key = `item:${item.id}`;
    setBusy(key, true);
    setPttMessage(null);
    try {
      const body = {
        orderItemIds: pttDraft.itemIds,
        ...(weight !== null
          ? {
              package: {
                weightGrams: Math.round(weight),
                ...(filledDims.length === 3 ? { widthCm: dims[0], lengthCm: dims[1], heightCm: dims[2] } : {}),
              },
            }
          : {}),
      };
      await mutateJson(`/vendor/shipments/${item.shipmentId}/ptt/register`, "POST", body);
      setPttDraft(null);
      setPttMessage({ itemId: item.id, text: "PTT gönderi kaydı oluşturuldu. Aşağıdaki adımlarla paketi PTT'ye teslim edin.", error: false });
      await refreshRows(siblingIds(item));
    } catch (err) {
      setPttMessage({ itemId: item.id, text: handleVendorApiError(err, "PTT kaydı oluşturulamadı"), error: true });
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
      await refreshRows(siblingIds(item));
    } catch (err) {
      setPttMessage({ itemId: item.id, text: handleVendorApiError(err, "PTT takip bilgisi güncellenemedi"), error: true });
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
      await refreshRows([item.id]);
    });
  }

  async function markReceived(item: VendorOrderItem, refund: VendorRefund) {
    await runRowAction(item.id, `refund:${refund.id}`, "Ürün teslim alındı olarak işaretlenemedi", async () => {
      await mutateJson(`/vendor/refunds/${refund.id}/received`, "POST");
      await refreshRows([item.id]);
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
  if (initialLoadFailed && !data) {
    return <VendorLoadFailure onRetry={() => void load()} />;
  }

  const counts = data?.counts ?? null;
  const items = data?.items ?? null;
  const pageCount = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;
  const currentPage = data?.page ?? page;

  return (
    <div>
      {data !== null && loadError && (
        <div className="alert alert-er" role="alert" style={{ marginBottom: 16 }}>
          <i className="fas fa-exclamation-circle" />
          <span>{loadError}</span>
          <button type="button" className="btn btn-sm btn-sec" style={{ marginLeft: "auto" }} onClick={() => void load()}>
            Tekrar Dene
          </button>
        </div>
      )}
      {counts && counts.refundRequests > 0 && filter !== "refund_requests" && (
        <div className="alert alert-wa" style={{ marginBottom: 16 }}>
          <i className="fas fa-rotate-left" />
          <span>{counts.refundRequests} iade talebi yanıtınızı ya da ürünü teslim almanızı bekliyor.</span>
          <button className="btn btn-sm btn-sec" style={{ marginLeft: "auto" }} type="button" onClick={() => changeFilter("refund_requests")}>
            İade taleplerini göster
          </button>
        </div>
      )}
      {counts && (counts.overdue > 0 || counts.warning > 0) && (
        <div className={`alert ${counts.overdue > 0 ? "alert-er" : "alert-wa"}`} style={{ marginBottom: 16 }}>
          <i className="fas fa-clock" />
          <span>
            {counts.overdue > 0
              ? `${counts.overdue} sipariş gecikti — en kısa sürede hazırlayıp kargolayın.`
              : `${counts.warning} sipariş süre aşımına yaklaşıyor.`}
          </span>
          <button className="btn btn-sm btn-sec" style={{ marginLeft: "auto" }} type="button" onClick={() => changeFilter("overdue")}>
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
          <div className="sc-val">{counts?.all ?? "—"}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-clock" /> Beklemede</div>
          <div className="sc-val" style={{ color: (counts?.pending ?? 0) > 0 ? "var(--wa)" : undefined }}>{counts?.pending ?? "—"}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-box" /> Hazırlanıyor</div>
          <div className="sc-val" style={{ color: (counts?.processing ?? 0) > 0 ? "var(--in)" : undefined }}>{counts?.processing ?? "—"}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-truck" /> Kargoda</div>
          <div className="sc-val" style={{ color: "var(--pu)" }}>{counts?.shipped ?? "—"}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-circle-check" /> Teslim Edildi</div>
          <div className="sc-val" style={{ color: "var(--ok)" }}>{counts?.delivered ?? "—"}</div>
        </div>
        <div className="stat-card">
          <div className="sc-label"><i className="fas fa-rotate-left" /> İade Talepleri</div>
          <div className="sc-val" style={{ color: (counts?.refundRequests ?? 0) > 0 ? "var(--wa)" : undefined }}>{counts?.refundRequests ?? "—"}</div>
          <div className="sc-sub">Yanıt bekleyen</div>
        </div>
      </div>

      <div className="card">
        <div className="ch">
          <h3>Siparişlerim</h3>
          {loading && data && <span style={{ fontSize: 12, color: "var(--tx3)" }}>Yükleniyor…</span>}
        </div>
        <div className="card-body" style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", paddingBottom: 0 }}>
          <input
            className="fi"
            style={{ maxWidth: 280 }}
            placeholder="Sipariş no, ürün veya alıcı adı ara…"
            aria-label="Siparişlerde ara"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          <div className="row4" style={{ gap: 6, flexWrap: "wrap" }}>
            {VENDOR_ORDER_FILTERS.map((f) => {
              const count = filterCount(f, counts);
              return (
                <button
                  key={f}
                  className={`btn btn-sm ${filter === f ? "btn-pr" : "btn-sec"}`}
                  onClick={() => changeFilter(f)}
                  type="button"
                  aria-pressed={filter === f}
                >
                  {f === "overdue" && <i className="fas fa-triangle-exclamation" style={{ marginRight: 4 }} />}
                  {f === "refund_requests" && <i className="fas fa-rotate-left" style={{ marginRight: 4 }} />}
                  {FILTER_LABEL[f]}{count !== null ? ` (${count})` : ""}
                </button>
              );
            })}
          </div>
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
        ) : counts?.all === 0 ? (
          <div className="empty">
            <i className="fas fa-shopping-bag" />
            <p>Henüz ödemesi tamamlanmış bir sipariş yok.</p>
          </div>
        ) : items.length === 0 ? (
          <div className="empty">
            <i className="fas fa-shopping-bag" />
            <p>{search ? "Aramanıza uyan bir sipariş yok." : "Bu filtreye uyan bir sipariş yok."}</p>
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
                {items.map((item) => {
                  const action = NEXT_ACTION[item.vendorStatus];
                  const refund = item.refund ?? null;
                  const itemBusy = busyKeys.has(`item:${item.id}`);
                  const refundBusy = refund ? busyKeys.has(`refund:${refund.id}`) : false;
                  const address = item.shippingAddress;
                  const urgency = orderUrgency(item);
                  const draft = shippingDraft?.itemId === item.id ? shippingDraft : null;
                  const draftCarrierName = draft ? draftCarrier(draft) : "";
                  const needsPttReleaseAck = Boolean(draft && !draft.correction && (pttReleaseNeedsAck(item) || draft.ackRequired) && draftCarrierName && !isPttCarrier(draftCarrierName));
                  const carrierLocked = Boolean(draft && !draft.correction && pttAccepted(item));
                  const pttTrackingLabel = item.shipmentProvider === "ptt" && item.inPttPackage && isPttCarrier(item.trackingCarrier ?? "") ? "PTT Barkodu" : "Takip No";
                  const packageItems = (item.shipmentItems ?? []).filter((row) => row.inPttPackage);
                  const pttFormDraft = pttDraft?.itemId === item.id ? pttDraft : null;
                  const openShipmentItems = (item.shipmentItems ?? []).filter((row) => OPEN_ITEM_STATUSES.includes(row.vendorStatus));
                  return (
                    <Fragment key={item.id}>
                      <tr>
                        <td data-label="Sipariş No">{item.orderNumber}{item.canViewBilling && <InvoiceRecipient id={item.id} />}</td>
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
                        <td data-label="Tutar">{money(item.total)}</td>
                        <td data-label="Durum">
                          <span className={`st st-${STATUS_CLASS[item.vendorStatus] ?? "muted"}`}>{STATUS_LABEL[item.vendorStatus] ?? item.vendorStatus}</span>
                          <div style={{ fontSize: 11, color: "var(--tx3)", marginTop: 4 }}>{ageLabel(item.orderCreatedAt)}</div>
                          {item.shipByDeadline && OPEN_ITEM_STATUSES.includes(item.vendorStatus) && (
                            <div style={{ fontSize: 11, color: "var(--tx2)", marginTop: 2 }} title={LATE_PENALTY_RULE_TEXT}>
                              Son kargolama: {formatIstanbul(item.shipByDeadline)}
                            </div>
                          )}
                          {item.vendorStatus === "shipped" && (
                            <div style={{ fontSize: 11, color: "var(--tx2)", marginTop: 2 }} title={DELIVERY_RULE_TEXT}>
                              {item.deliveryMode === "ptt"
                                ? "PTT teslim ettiğinde otomatik işaretlenir"
                                : item.autoDeliveryAt
                                  ? `Müşteri onaylar ya da ${formatIstanbul(item.autoDeliveryAt)} tarihinde otomatik teslim sayılır`
                                  : "Müşteri onaylar ya da kargoya verilişten 10 gün sonra otomatik teslim sayılır"}
                            </div>
                          )}
                          {item.latePenaltyAmount && (
                            <div style={{ marginTop: 2 }}>
                              <span
                                className="st st-danger"
                                title={OPEN_ITEM_STATUSES.includes(item.vendorStatus)
                                  ? "48 iş saati içinde kargoya verilmedi; ceza bir sonraki hakedişinizden düşülecek. Sipariş iptal edilmedi, lütfen en kısa sürede kargolayın."
                                  : "Ürün son kargolama tarihinden sonra kargoya verildi; ceza bir sonraki hakedişinizden düşülecek."}
                              >
                                <i className="fas fa-gavel" /> Geç kargo cezası {money(item.latePenaltyAmount)}
                              </span>
                            </div>
                          )}
                          {urgency !== "ok" && (
                            <div style={{ marginTop: 2 }}>
                              <span className={`st ${urgency === "overdue" ? "st-danger" : "st-warn"}`}>
                                <i className="fas fa-clock" /> {urgency === "overdue" ? "Gecikti" : "Yaklaşıyor"}
                              </span>
                            </div>
                          )}
                          {item.pttAttention && (
                            <div style={{ marginTop: 4, fontSize: 11, color: "var(--er)" }} role="status">
                              <i className="fas fa-triangle-exclamation" /> {item.pttAttention}
                            </div>
                          )}
                          {refund && (
                            <div style={{ marginTop: 4 }}>
                              <span className={`st st-${refundStatusBadge(refund.status).cls}`}>
                                {(refund.source === "vendor_cancel" || refund.source === "customer_cancel" || refund.source === "admin") && refund.status === "item_received"
                                  ? "İptal: Para İadesi Bekleniyor"
                                  : refund.status === "approved" && refund.returnShippedAt
                                    ? "İade kargoda: teslim alın"
                                    : refundStatusBadge(refund.status).label}
                              </span>
                            </div>
                          )}
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button
                            className="btn btn-sec btn-sm"
                            aria-expanded={expandedId === item.id}
                            onClick={() => setExpandedId(expandedId === item.id ? null : item.id)}
                          >
                            {expandedId === item.id ? "Gizle" : refund?.status === "pending" ? "İadeyi İncele" : "Detay"}
                          </button>
                          {action && (
                            <button className="btn btn-sec btn-sm" style={{ marginLeft: 6 }} disabled={itemBusy} onClick={() => advance(item)}>
                              {action.label}
                            </button>
                          )}
                          {/* bkz. mağaza UI denetimi VU-6 ve satıcı denetimi: iptal edilemeyen
                              kalemde (askıdaki mağaza, PTT paketi kabul etmiş) düğme kapalı +
                              gerekçe. */}
                          {OPEN_ITEM_STATUSES.includes(item.vendorStatus) && (
                            <button
                              className="btn btn-sec btn-sm"
                              style={{ marginLeft: 6, color: item.cancelBlockedReason ? undefined : "var(--er)" }}
                              disabled={itemBusy || Boolean(item.cancelBlockedReason)}
                              title={item.cancelBlockedReason ?? undefined}
                              aria-describedby={item.cancelBlockedReason ? `cancel-reason-${item.id}` : undefined}
                              onClick={() => setConfirmAction({ kind: "cancel", item })}
                            >
                              İptal Et
                            </button>
                          )}
                          {item.cancelBlockedReason && OPEN_ITEM_STATUSES.includes(item.vendorStatus) && (
                            <div id={`cancel-reason-${item.id}`} style={{ color: "var(--tx3)", fontSize: 11, marginTop: 4, maxWidth: 260, marginLeft: "auto" }}>
                              {item.cancelBlockedReason}
                            </div>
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
                                      {item.trackingCarrier} · {pttTrackingLabel}: {item.trackingNumber}
                                      {item.shipmentId && (
                                        <span style={{ color: "var(--tx3)" }}> (Gönderi #{item.shipmentId})</span>
                                      )}
                                    </p>
                                  </>
                                )}
                                {item.canCorrectTracking && !draft && (
                                  <button type="button" className="btn btn-sec btn-sm" disabled={itemBusy} onClick={() => openShippingForm(item, true)}>
                                    Kargo Bilgisini Düzelt
                                  </button>
                                )}
                              </div>
                            </div>

                            {item.shipmentId && (
                              <div style={{ borderTop: "1px solid var(--bd)", marginTop: 10, paddingTop: 12, fontSize: "0.85rem" }}>
                                <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
                                  <div>
                                    <strong>PTT Kargo Entegrasyonu</strong>
                                    <p style={{ marginTop: 4, color: "var(--tx2)" }}>
                                      {item.inPttPackage === false && item.shipmentProvider === "ptt" && !["not_registered", "registration_failed", "cancelled"].includes(item.shipmentProviderStatus ?? "")
                                        ? "Bu ürün gönderinin PTT kaydına dahil değil; ayrıca kargolamanız gerekir."
                                        : PTT_STATUS_LABEL[item.shipmentProviderStatus ?? "not_registered"]}
                                      {item.shipmentProviderReference && item.inPttPackage ? ` · Referans: ${item.shipmentProviderReference}` : ""}
                                      {item.pttBarcode ? ` · PTT Barkodu: ${item.pttBarcode}` : ""}
                                    </p>
                                    {packageItems.length > 1 && (
                                      <p style={{ marginTop: 4, color: "var(--tx2)" }}>
                                        Bu PTT kaydındaki ürünler: {packageItems.map((row) => `${row.productNameSnapshot} (${row.quantity} adet)`).join(", ")}
                                      </p>
                                    )}
                                  </div>
                                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                                    {/* bkz. mağaza UI denetimi VU-8: kargolanmış/teslim edilmiş/iptal
                                        edilmiş kalemlerde PTT kaydı mevcut takibi PTT barkoduyla ezerdi. */}
                                    {OPEN_ITEM_STATUSES.includes(item.vendorStatus) &&
                                      (!item.shipmentProviderStatus || ["not_registered", "registration_failed"].includes(item.shipmentProviderStatus)) && (
                                      <button type="button" className="btn btn-pr btn-sm" disabled={itemBusy} onClick={() => openPttForm(item)}>
                                        PTT Barkodu Oluştur
                                      </button>
                                    )}
                                    {item.shipmentProvider === "ptt" && item.shipmentProviderStatus !== "not_registered" && item.inPttPackage !== false && (
                                      <button type="button" className="btn btn-sec btn-sm" disabled={itemBusy} onClick={() => refreshPtt(item)}>
                                        PTT Takibini Yenile
                                      </button>
                                    )}
                                  </div>
                                </div>
                                {hasLivePttRegistration(item) && OPEN_ITEM_STATUSES.includes(item.vendorStatus) && (
                                  <ol style={{ marginTop: 8, paddingLeft: 18, color: "var(--tx2)" }}>
                                    <li>Paketi hazırlayın; PTT barkodunu{item.pttBarcode ? ` (${item.pttBarcode})` : ""} ya da referansı{item.shipmentProviderReference ? ` (${item.shipmentProviderReference})` : ""} paketin üzerine yazın.</li>
                                    <li>Paketi PTT şubesine ya da PTT kuryesine teslim edin.</li>
                                    <li>Teslim ettikten sonra &quot;Kargoya Ver&quot; ile kaydedin: PTT Kargo ve barkod hazır gelir.</li>
                                    <li>PTT paketi kabul edince takip otomatik başlar; teslimde ürün otomatik teslim edildi sayılır.</li>
                                  </ol>
                                )}
                                {pttFormDraft && (
                                  <div style={{ marginTop: 10, padding: 12, background: "var(--s2)", borderRadius: 8 }}>
                                    {openShipmentItems.length > 1 && (
                                      <fieldset style={{ border: 0, padding: 0, margin: "0 0 10px" }}>
                                        <legend style={{ fontWeight: 600, marginBottom: 6 }}>PTT paketine girecek ürünler</legend>
                                        {openShipmentItems.map((row) => (
                                          <label key={row.id} style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 4 }}>
                                            <input
                                              type="checkbox"
                                              checked={pttFormDraft.itemIds.includes(row.id)}
                                              onChange={(e) => setPttDraft({
                                                ...pttFormDraft,
                                                error: null,
                                                itemIds: e.target.checked
                                                  ? [...pttFormDraft.itemIds, row.id]
                                                  : pttFormDraft.itemIds.filter((id) => id !== row.id),
                                              })}
                                            />
                                            {row.productNameSnapshot}{row.variantLabel ? ` (${row.variantLabel})` : ""} · {row.quantity} adet
                                          </label>
                                        ))}
                                        <p style={{ color: "var(--tx3)", fontSize: 12 }}>
                                          Seçmediğiniz ürünler bu PTT kaydına girmez; onları başka bir kargoyla gönderin ya da iptal edin.
                                        </p>
                                      </fieldset>
                                    )}
                                    <p style={{ marginBottom: 8, color: "var(--tx2)" }}>
                                      Üründe ağırlık kayıtlıysa alanları boş bırakabilirsiniz. Paketin gerçek ağırlığı/ölçüsü farklıysa ağırlığı gram, ölçüleri santimetre olarak girin (ölçü girerseniz ağırlık da gerekir).
                                    </p>
                                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                                      <input className="fi" style={{ maxWidth: 150 }} inputMode="numeric" placeholder="Ağırlık (gram)" aria-label="Paket ağırlığı (gram)" value={pttFormDraft.weight} onChange={(e) => setPttDraft({ ...pttFormDraft, weight: e.target.value, error: null })} />
                                      <input className="fi" style={{ maxWidth: 110 }} inputMode="decimal" placeholder="En (cm)" aria-label="Paket eni (cm)" value={pttFormDraft.width} onChange={(e) => setPttDraft({ ...pttFormDraft, width: e.target.value, error: null })} />
                                      <input className="fi" style={{ maxWidth: 110 }} inputMode="decimal" placeholder="Boy (cm)" aria-label="Paket boyu (cm)" value={pttFormDraft.length} onChange={(e) => setPttDraft({ ...pttFormDraft, length: e.target.value, error: null })} />
                                      <input className="fi" style={{ maxWidth: 130 }} inputMode="decimal" placeholder="Yükseklik (cm)" aria-label="Paket yüksekliği (cm)" value={pttFormDraft.height} onChange={(e) => setPttDraft({ ...pttFormDraft, height: e.target.value, error: null })} />
                                      <button type="button" className="btn btn-pr btn-sm" disabled={itemBusy} onClick={() => registerWithPtt(item)}>
                                        {itemBusy ? "Oluşturuluyor..." : "Kaydı Onayla"}
                                      </button>
                                    </div>
                                    {pttFormDraft.error && (
                                      <p role="alert" style={{ color: "var(--er)", marginTop: 8 }}>{pttFormDraft.error}</p>
                                    )}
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
                                  <p role={pttMessage.error ? "alert" : "status"} style={{ marginTop: 8, color: pttMessage.error ? "var(--er)" : undefined }}>
                                    {pttMessage.text}
                                  </p>
                                )}
                              </div>
                            )}

                            {refund && (
                              <div style={{ borderTop: "1px solid #eee", marginTop: 8, paddingTop: 8, fontSize: "0.85rem" }}>
                                <strong>İade Talebi</strong>
                                <span style={{ color: "var(--tx3)", marginLeft: 6 }}>({ageLabel(refund.requestedAt)} açıldı)</span>
                                <p style={{ marginTop: 4 }}>{refund.reason}</p>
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
                                      aria-label="Müşteriye not"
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
                                    <p style={{ marginTop: 6, color: "var(--tx3)", fontSize: 12 }}>
                                      Birkaç gün içinde yanıt vermezseniz talebi yönetim sizin adınıza karara bağlayabilir.
                                    </p>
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
                                {refund.adminNote && refund.source === "customer" && (
                                  <p style={{ marginTop: 8 }}>
                                    <strong>Yönetimin kararı:</strong> {refund.adminNote}
                                  </p>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                      {draft && (
                        <tr>
                          <td colSpan={6}>
                            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end", padding: "8px 0" }}>
                              <div>
                                <label htmlFor={`carrier-${item.id}`} style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>Kargo Firması</label>
                                <select
                                  id={`carrier-${item.id}`}
                                  className="fi"
                                  value={draft.carrier}
                                  disabled={carrierLocked}
                                  onChange={(e) => {
                                    const nextCarrier = e.target.value;
                                    setShippingDraft({
                                      ...draft,
                                      carrier: nextCarrier,
                                      pttReleaseAck: false,
                                      // PTT'den başka firmaya geçince PTT barkodu numara alanında kalmasın.
                                      trackingNumber: !draft.correction && item.pttBarcode && draft.trackingNumber === item.pttBarcode && !isPttCarrier(nextCarrier)
                                        ? ""
                                        : !draft.correction && item.pttBarcode && isPttCarrier(nextCarrier) && !draft.trackingNumber
                                          ? item.pttBarcode
                                          : draft.trackingNumber,
                                    });
                                  }}
                                >
                                  {CARRIER_OPTIONS.map((c) => (
                                    <option key={c} value={c}>
                                      {c}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              {draft.carrier === "Diğer" && (
                                <div>
                                  <label htmlFor={`custom-carrier-${item.id}`} style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>Firma Adı</label>
                                  <input id={`custom-carrier-${item.id}`} className="fi" maxLength={60} value={draft.customCarrier} onChange={(e) => setShippingDraft({ ...draft, customCarrier: e.target.value, pttReleaseAck: false })} />
                                </div>
                              )}
                              <div>
                                <label htmlFor={`tracking-${item.id}`} style={{ fontSize: "0.75rem", display: "block", marginBottom: 4 }}>
                                  {isPttCarrier(draftCarrierName) && item.pttBarcode ? "PTT Barkodu" : "Takip Numarası"}
                                </label>
                                <input id={`tracking-${item.id}`} className="fi" maxLength={100} value={draft.trackingNumber} onChange={(e) => setShippingDraft({ ...draft, trackingNumber: e.target.value })} />
                              </div>
                              <button
                                className="btn btn-pr btn-sm"
                                disabled={itemBusy || !draft.trackingNumber.trim() || !draftCarrierName || (needsPttReleaseAck && !draft.pttReleaseAck)}
                                onClick={() => submitShipping(item)}
                              >
                                {itemBusy ? "Kaydediliyor..." : draft.correction ? "Kargo Bilgisini Güncelle" : "Kargoya Verildi Olarak Kaydet"}
                              </button>
                              <button className="btn btn-sec btn-sm" onClick={() => setShippingDraft(null)}>
                                Vazgeç
                              </button>
                            </div>
                            {carrierLocked && (
                              <p style={{ fontSize: 12, color: "var(--tx2)" }}>PTT bu paketi teslim aldı; kargo firması PTT Kargo, takip numarası PTT barkodudur.</p>
                            )}
                            {draft.correction && (
                              <p style={{ fontSize: 12, color: "var(--tx2)" }}>
                                Müşteriye yeni takip bilgisiyle bildirim gönderilir. Otomatik teslim tarihi değişmez.
                              </p>
                            )}
                            {needsPttReleaseAck && (
                              <div className="alert alert-wa" role="alert" style={{ marginTop: 6 }}>
                                <i className="fas fa-triangle-exclamation" />
                                <label style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                                  <input
                                    type="checkbox"
                                    checked={draft.pttReleaseAck}
                                    onChange={(e) => setShippingDraft({ ...draft, pttReleaseAck: e.target.checked })}
                                  />
                                  <span>
                                    Bu ürün için PTT kaydınız var. Ürünü {draftCarrierName} ile gönderdiyseniz PTT kaydınız silinecek
                                    {item.pttBarcode ? ` (barkod ${item.pttBarcode} kullanılamaz hâle gelir)` : ""}. Paketi PTT&apos;ye teslim ettiyseniz &quot;PTT Kargo&quot;yu seçin.
                                    Onaylıyorum.
                                  </span>
                                </label>
                              </div>
                            )}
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
              disabled={currentPage === 1 || loading}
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
              disabled={currentPage === pageCount || loading}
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
