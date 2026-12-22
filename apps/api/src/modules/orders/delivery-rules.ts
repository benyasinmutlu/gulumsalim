import { foldPttText, type PttTrackingEvent } from "../shipping/ptt.client";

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

// Satıcının kargo formundaki taşıyıcı adı serbest metindir ("PTT Kargo",
// "ptt" ...). SQL tarafı aynı kuralı ILIKE '%ptt%' ile uygular
// (bkz. vendors/delivery-confirmation.ts autoConfirmCandidateFilter).
export function isPttCarrierName(carrier: string | null | undefined): boolean {
  return typeof carrier === "string" && carrier.toLowerCase().includes("ptt");
}

// PTT bekleme kuralı (müşteri onayı ve otomatik onay kapalı) yalnız PTT o
// kalemin GERÇEK taşıyıcısıyken uygulanır. "registered" = PTT ön kaydı var
// ama PTT gönderiyi henüz kabul etmedi; satıcı kalemi bu sırada başka bir
// kargoyla gönderdiyse (itemCarrier PTT değil) kalem diğer kargolar gibi
// müşteri onayı / N günlük otomatik onayla teslim edilir. PTT gönderiyi
// kabul ettikten sonra ("tracking"/"delivered") PTT kaydı belirleyicidir.
// itemCarrier verilmezse (eski çağrılar) PTT bekleme kuralı korunur.
// inPttPackage === false: kalem gönderinin PTT kaydına (paketine) hiç dahil
// edilmedi ya da başka kargoyla gönderildi (bkz. 0102 order_items.in_ptt_package):
// PTT kaydı kabul edilmiş olsa bile bu kalem diğer kargolar gibi teslim edilir;
// aksi halde PTT paketinde olmayan kalem sonsuza dek "Kargoda" kalırdı.
export function isPttTrackedShipment(
  provider: string | null | undefined,
  providerStatus: string | null | undefined,
  itemCarrier?: string | null,
  inPttPackage?: boolean | null,
): boolean {
  if (provider !== "ptt" || typeof providerStatus !== "string") return false;
  if (!(PTT_TRACKED_PROVIDER_STATUSES as readonly string[]).includes(providerStatus)) return false;
  if (inPttPackage === false) return false;
  if (providerStatus === "registered" && itemCarrier && !isPttCarrierName(itemCarrier)) return false;
  return true;
}

// Satıcı ve müşteri ekranları için kalemin teslim yolu.
export type DeliveryMode = "ptt" | "customer_or_auto";

export function deliveryModeOf(
  provider: string | null | undefined,
  providerStatus: string | null | undefined,
  itemCarrier?: string | null,
  inPttPackage?: boolean | null,
): DeliveryMode {
  return isPttTrackedShipment(provider, providerStatus, itemCarrier, inPttPackage) ? "ptt" : "customer_or_auto";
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
  trackingCarrier?: string | null;
  inPttPackage?: boolean | null;
}): boolean {
  return input.paymentStatus === "paid"
    && input.vendorStatus === "shipped"
    && !isPttTrackedShipment(input.shipmentProvider, input.shipmentProviderStatus, input.trackingCarrier, input.inPttPackage);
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
// isteğe bağlı "SS:dd(:ss)" saatiyle gelebilir. Saat yoksa varsayılan o
// günün SONU (İstanbul 23:59:59.999): cayma süresi teslimden başlar ve gün
// içindeki gerçek saat bilinmeden süreyi kısaltmak müşterinin aleyhine olur.
// dateOnly="startOfDay" o günün BAŞINI (00:00) verir (bkz. pttHandoverDate).
// Türkiye 2016'dan beri sabit UTC+3'tür.
export function parsePttDate(
  value: string | null | undefined,
  dateOnly: "endOfDay" | "startOfDay" = "endOfDay",
): Date | null {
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
  const startOfDay = dateOnly === "startOfDay";
  const [hh, mm, ss] = time ? time.split(":").map(Number) : startOfDay ? [0, 0, 0] : [23, 59, 59];
  if (hh! > 23 || mm! > 59 || (ss ?? 0) > 59) return null;
  const ms = time || startOfDay ? 0 : 999;
  const utc = Date.UTC(year, month - 1, day, hh! - 3, mm!, ss ?? 0, ms);
  const parsed = new Date(utc);
  // 31/02 gibi takvimde olmayan günler Date.UTC'de taşar; reddedilir.
  const istanbul = new Date(utc + 3 * 60 * 60 * 1000);
  if (istanbul.getUTCDate() !== day || istanbul.getUTCMonth() !== month - 1) return null;
  return parsed;
}

// İade hareketi: "İADE EDİLDİ", "GÖNDERİCİYE İADE", "GÖNDERİCİYE TESLİM
// EDİLDİ" gibi. Metin Türkçe karakterli ya da ASCII ("IADE") gelebilir
// (bkz. foldPttText). TESALAN (teslim alan) iadede de dolu olabildiği için
// teslim kararı yalnız ona bakmaz (bkz. ptt-rules.ts pttTrackingOutcome).
// "İADELİ" (İADELİ TAAHHÜTLÜ gibi hizmet/ürün adları) iade DEĞİLDİR: bu adı
// taşıyan her normal gönderi iade sayılırsa hiçbiri teslim edilmiş olmaz ve
// satıcı hakedişi hiç serbest kalmaz.
const PTT_RETURN_WORD = /(^|[^a-z])iade(?!li)/;

export function isPttReturnEvent(event: Pick<PttTrackingEvent, "description">): boolean {
  const text = foldPttText(event.description);
  return PTT_RETURN_WORD.test(text) || text.includes("gondericiye");
}

export function pttTrackingIndicatesReturn(events: readonly Pick<PttTrackingEvent, "description">[] | null | undefined): boolean {
  return Array.isArray(events) && events.some(isPttReturnEvent);
}

function isDeliveryEvent(event: PttTrackingEvent): boolean {
  // "teslim edilemedi" (başarısız deneme) eşleşmesin diye tam ifade aranır;
  // "İADE ... TESLİM EDİLDİ" (göndericiye teslim) alıcıya teslim değildir.
  return foldPttText(event.description).includes("teslim edildi") && !isPttReturnEvent(event);
}

// PTT'nin gönderiyi fiziksel olarak teslim aldığı an (geç kargo cezası ve
// "kargoya verildi" için): açıklaması "kabul" içeren en erken hareket, yoksa
// en erken tarihli hareket. Saatsiz tarih o günün BAŞI sayılır: ceza,
// tarihin belirsizliğiyle satıcı aleyhine yazılmaz. Okunamayan ya da `now`dan
// ileri tarihler yok sayılır; hiç okunabilir hareket yoksa null.
export function pttHandoverDate(events: readonly PttTrackingEvent[] | null | undefined, now: Date): Date | null {
  const list = Array.isArray(events) ? events : [];
  const dated = list
    .map((event) => ({ event, at: parsePttDate(event.date, "startOfDay") }))
    .filter((entry): entry is { event: PttTrackingEvent; at: Date } => entry.at !== null && entry.at.getTime() <= now.getTime());
  const earliest = (entries: typeof dated) =>
    entries.reduce<Date | null>((min, entry) => (min === null || entry.at.getTime() < min.getTime() ? entry.at : min), null);
  return earliest(dated.filter((entry) => foldPttText(entry.event.description).includes("kabul"))) ?? earliest(dated);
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
