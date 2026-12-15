import type { PttTrackingEvent } from "../shipping/ptt.client";

// Owner kararı (2026-12-15): "teslim edildi" artık satıcının tıklaması değil.
// delivered_at hem müşterinin 14 günlük cayma süresini (withdrawal-policy.ts)
// hem satıcının 14 günlük hakediş blokajını (vendor-escrow.ts) hem de
// komisyon tahakkukunu (order_item.delivered muhasebe olayı) başlatır; bu
// yüzden teslimi yalnız şu kaynaklar işaretler:
//   - ptt:      PTT barkodlu gönderide PTT takip kaydı "teslim edildi" dediğinde,
//               PTT'nin teslim tarihiyle (ptt-shipment.service.ts),
//   - customer: diğer kargolarda müşterinin "Teslim aldım" onayıyla,
//   - auto:     diğer kargolarda kargoya verilişten N gün (varsayılan 10) sonra,
//   - admin:    yöneticinin gerekçeli elle düzeltmesiyle (denetim günlüğüne yazılır).
// Bu dosya DB'ye dokunmayan saf kuralları tutar (birim testleri: delivery-rules.test.ts).
export type DeliverySource = "ptt" | "customer" | "auto" | "admin";

// PTT barkodu oluşmuş ve takip edilen gönderi durumları. "delivered": PTT
// teslim etti ama kalemler henüz işaretlenmemiş olabilir (tarama tamamlar).
export const PTT_TRACKED_PROVIDER_STATUSES = ["registered", "tracking", "delivered"] as const;

export function isPttTrackedShipment(provider: string | null | undefined, providerStatus: string | null | undefined): boolean {
  return provider === "ptt"
    && typeof providerStatus === "string"
    && (PTT_TRACKED_PROVIDER_STATUSES as readonly string[]).includes(providerStatus);
}

// Satıcı ve müşteri ekranları için kalemin teslim yolu.
export type DeliveryMode = "ptt" | "customer_or_auto";

export function deliveryModeOf(provider: string | null | undefined, providerStatus: string | null | undefined): DeliveryMode {
  return isPttTrackedShipment(provider, providerStatus) ? "ptt" : "customer_or_auto";
}

export const PTT_DELIVERY_AUTOMATIC_MESSAGE =
  "Bu gönderi PTT Kargo ile takip ediliyor; PTT teslim kaydı geldiğinde ürün otomatik olarak teslim edildi işaretlenir.";

export function sellerDeliveryBlockedMessage(pttTracked: boolean, autoConfirmDays: number): string {
  if (pttTracked) return PTT_DELIVERY_AUTOMATIC_MESSAGE;
  return `Teslimat satıcı tarafından işaretlenemez: müşteri "Teslim aldım" ile onaylar ya da ürün kargoya verilişten ${autoConfirmDays} gün sonra otomatik teslim sayılır.`;
}

export function isCustomerDeliveryConfirmable(input: {
  paymentStatus: string;
  vendorStatus: string;
  shipmentProvider: string | null;
  shipmentProviderStatus: string | null;
}): boolean {
  return input.paymentStatus === "paid"
    && input.vendorStatus === "shipped"
    && !isPttTrackedShipment(input.shipmentProvider, input.shipmentProviderStatus);
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Bu andan önce (ya da tam o anda) kargoya verilmiş kalemler otomatik teslim sayılır.
export function autoConfirmCutoff(now: Date, days: number): Date {
  return new Date(now.getTime() - days * DAY_MS);
}

// Satıcı/müşteri ekranında gösterilen "otomatik teslim tarihi". PTT ile takip
// edilen ya da kargoya verilmemiş kalemlerde null.
export function autoDeliveryDueAt(input: {
  vendorStatus: string;
  shippedAt: Date | string | null;
  pttTracked: boolean;
  days: number;
}): Date | null {
  if (input.vendorStatus !== "shipped" || input.pttTracked || !input.shippedAt) return null;
  const shippedAt = input.shippedAt instanceof Date ? input.shippedAt : new Date(input.shippedAt);
  if (Number.isNaN(shippedAt.getTime())) return null;
  return new Date(shippedAt.getTime() + input.days * DAY_MS);
}

// PTT tarih alanı (ITARIH) "gg/aa/yyyy", "gg.aa.yyyy" ya da ISO biçiminde,
// isteğe bağlı "SS:dd(:ss)" saatiyle gelebilir. Saat yoksa o günün SONU
// (İstanbul 23:59:59.999) kullanılır: cayma süresi teslimden başlar ve gün
// içindeki gerçek saat bilinmeden süreyi kısaltmak müşterinin aleyhine olur.
// Türkiye 2016'dan beri sabit UTC+3'tür.
export function parsePttDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const text = value.trim();
  let day: number, month: number, year: number;
  let time: string | undefined;
  const tr = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})(?:[ T]+(\d{1,2}:\d{2}(?::\d{2})?))?$/.exec(text);
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?/.exec(text);
  if (tr) {
    day = Number(tr[1]);
    month = Number(tr[2]);
    year = Number(tr[3]);
    time = tr[4];
  } else if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
    time = iso[4];
  } else {
    return null;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 2000) return null;
  const [hh, mm, ss] = time ? time.split(":").map(Number) : [23, 59, 59];
  if (hh! > 23 || mm! > 59 || (ss ?? 0) > 59) return null;
  const ms = time ? 0 : 999;
  const utc = Date.UTC(year, month - 1, day, hh! - 3, mm!, ss ?? 0, ms);
  const parsed = new Date(utc);
  // 31/02 gibi takvimde olmayan günler Date.UTC'de taşar; reddedilir.
  const istanbul = new Date(utc + 3 * 60 * 60 * 1000);
  if (istanbul.getUTCDate() !== day || istanbul.getUTCMonth() !== month - 1) return null;
  return parsed;
}

function isDeliveryEvent(event: PttTrackingEvent): boolean {
  const text = (event.description ?? "").toLocaleLowerCase("tr-TR");
  // "teslim edilemedi" (başarısız deneme) eşleşmesin diye tam ifade aranır.
  return text.includes("teslim edildi");
}

// PTT teslim hareketinin tarihi: önce açıklaması "teslim edildi" olan en son
// hareket, yoksa (TESALAN dolu olduğundan teslim kesin) en son hareket.
// Okunamazsa ya da gelecekteyse `now` döner. `now`dan ileri tarih yazılmaz.
export function pttDeliveryDate(events: readonly PttTrackingEvent[] | null | undefined, now: Date): Date {
  const list = Array.isArray(events) ? [...events] : [];
  const ordered = list
    .map((event, index) => ({ event, index }))
    .sort((a, b) => (a.event.sequence ?? a.index) - (b.event.sequence ?? b.index) || a.index - b.index)
    .map(({ event }) => event);
  const deliveryEvents = ordered.filter(isDeliveryEvent);
  const candidate = deliveryEvents.at(-1) ?? ordered.at(-1);
  const parsed = parsePttDate(candidate?.date);
  if (!parsed || parsed.getTime() > now.getTime()) return now;
  return parsed;
}
