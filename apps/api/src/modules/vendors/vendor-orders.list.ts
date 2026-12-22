// Satıcı sipariş listesinin DB'ye dokunmayan kuralları (birim testleri:
// vendor-orders.list.test.ts; uygulayan: vendor-orders.repository.ts).

// Liste filtreleri. "open" = hazırlanmayı bekleyen + hazırlanan (panel
// "Gönderim bekleyen siparişler" bağlantısı), "refund_requests" = süren müşteri
// iade talebi olan kalemler, "overdue" = geciken/süresi yaklaşan açık kalemler.
export const VENDOR_ORDER_FILTERS = [
  "all",
  "open",
  "pending",
  "processing",
  "shipped",
  "delivered",
  "cancelled",
  "refunded",
  "refund_requests",
  "overdue",
] as const;
export type VendorOrderFilter = (typeof VENDOR_ORDER_FILTERS)[number];

export const VENDOR_ORDER_PAGE_SIZE = 15;
export const VENDOR_ORDER_MAX_PAGE_SIZE = 50;

// Bu durumlardaki müşteri iade talebi "süren" talep sayılır (İade talepleri filtresi).
export const ACTIVE_CUSTOMER_REFUND_STATUSES = ["pending", "approved", "item_received", "refunding"] as const;

export type OrderUrgency = "overdue" | "warning" | "ok";

const OPEN_STATUSES = new Set(["pending", "processing"]);
const SLA_HOURS: Record<string, { warn: number; over: number }> = {
  pending: { warn: 12, over: 24 },
  processing: { warn: 24, over: 48 },
};

// Geciken sipariş (SLA): yalnız aksiyon bekleyen (pending/processing) kalemler.
// Geç kargo cezasının son tarihi (48 iş saati) biliniyorsa ona göre: geçtiyse
// "overdue", 12 saatten az kaldıysa "warning". Bilinmiyorsa sipariş yaşına göre.
export function orderUrgency(input: {
  vendorStatus: string;
  shipByDeadline: string | Date | null;
  orderCreatedAt: string | Date;
}, now: Date): OrderUrgency {
  if (!OPEN_STATUSES.has(input.vendorStatus)) return "ok";
  if (input.shipByDeadline) {
    const left = (new Date(input.shipByDeadline).getTime() - now.getTime()) / 36e5;
    if (left <= 0) return "overdue";
    if (left <= 12) return "warning";
    return "ok";
  }
  const sla = SLA_HOURS[input.vendorStatus]!;
  const hours = (now.getTime() - new Date(input.orderCreatedAt).getTime()) / 36e5;
  if (hours >= sla.over) return "overdue";
  if (hours >= sla.warn) return "warning";
  return "ok";
}

export function clampPage(page: number, total: number, pageSize: number): number {
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  return Math.min(Math.max(1, page), pageCount);
}

// PTT ön kaydının iptali kilitlediği durumlar: kayıt sonucu belirsizken ya da
// PTT paketi teslim aldıktan sonra. Ön kayıt ("registered", hareket yok) iptali
// engellemez; paketteki son açık kalem iptal edilince ön kayıt PTT'den silinir.
const PTT_UNCERTAIN_STATUSES = new Set(["registering", "registration_pending"]);
const PTT_ACCEPTED_STATUSES = new Set(["tracking", "delivered"]);

export interface PttCancelState {
  provider: string | null;
  providerStatus: string | null;
  providerEvents: unknown;
  // Kalem gönderinin PTT paketinde mi (0102). Pakette olmayan kalem PTT
  // kaydından bağımsızdır ve her zaman iptal edilebilir.
  inPttPackage: boolean;
}

export type PttCancelLock = "uncertain" | "accepted" | null;

export function pttCancelLock(state: PttCancelState): PttCancelLock {
  if (state.provider !== "ptt" || !state.inPttPackage || !state.providerStatus) return null;
  if (PTT_UNCERTAIN_STATUSES.has(state.providerStatus)) return "uncertain";
  if (PTT_ACCEPTED_STATUSES.has(state.providerStatus)) return "accepted";
  if (state.providerStatus === "registered" && Array.isArray(state.providerEvents) && state.providerEvents.length > 0) return "accepted";
  return null;
}

export const PTT_CANCEL_LOCK_MESSAGE: Record<Exclude<PttCancelLock, null>, string> = {
  uncertain: "PTT kaydının sonucu doğrulanıyor (en geç 2 saat). Sonuç gelince iptal edebilirsiniz.",
  accepted: "PTT paketi teslim aldığı için bu ürün artık iptal edilemez. Bir sorun varsa Mesajlar > Yönetimle Mesajlaşma'dan bize yazın.",
};

export const SUSPENDED_CANCEL_MESSAGE =
  "Mağazanız askıdayken sipariş iptali yapılamaz; iptal için Mesajlar > Yönetimle Mesajlaşma'dan bize yazın.";

// "İptal Et" düğmesinin neden kapalı olduğu (null = iptal edilebilir ya da
// kalem zaten iptal edilebilir bir durumda değil).
export function vendorCancelBlockedReason(input: PttCancelState & { vendorStatus: string; suspended: boolean }): string | null {
  if (!OPEN_STATUSES.has(input.vendorStatus)) return null;
  if (input.suspended) return SUSPENDED_CANCEL_MESSAGE;
  const lock = pttCancelLock(input);
  return lock ? PTT_CANCEL_LOCK_MESSAGE[lock] : null;
}

const STATUS_LABEL_TR: Record<string, string> = {
  pending: "Beklemede",
  processing: "Hazırlanıyor",
  shipped: "Kargoda",
  delivered: "Teslim edildi",
  cancelled: "İptal edildi",
  refunded: "İade edildi",
};

// Satıcıya dönen geçiş hatası: ham durum kodu yerine Türkçe etiket.
export function statusTransitionMessage(current: string, next: string): string {
  const from = STATUS_LABEL_TR[current] ?? current;
  const to = STATUS_LABEL_TR[next] ?? next;
  if (current === "cancelled") return `Bu ürün iptal edildiği için "${to}" durumuna geçirilemez. Sayfayı yenileyin.`;
  if (current === next) return `Ürün zaten "${from}" durumunda. Sayfayı yenileyin.`;
  return `"${from}" durumundaki ürün "${to}" durumuna geçirilemez. Sayfayı yenileyin.`;
}
