import type { PttPackage, PttTrackingResult } from "./ptt.client";
import { isPttCarrierName, pttTrackingIndicatesReturn } from "../orders/delivery-rules";

// PTT kayıt yaşam döngüsünün DB'ye dokunmayan kuralları
// (birim testleri: ptt-rules.test.ts; uygulayan: ptt-shipment.service.ts).

// Sonucu belirsiz (registration_pending) bir kabulEkle2 denemesinin referans
// sorgusunda görünmesi için beklenen süre. Dolunca kayıt referansVeriSil ile
// PTT'den temizlenir; PTT silmeyi ya da kaydın olmadığını doğrularsa gönderi
// registration_failed olur (satıcı yeniden deneyebilir ya da başka kargo
// seçebilir). Silme sonucu belirsizse beklemede kalır.
export const PTT_PENDING_TIMEOUT_MS = 2 * 60 * 60 * 1000;

// "registering": kabulEkle2 çağrısı sürüyor. İstemci zaman aşımı en fazla
// 60 sn (env PTT_TIMEOUT_MS); 5 dakikadan eski satır, sürecin çağrı ortasında
// öldüğü (deploy/çökme) anlamına gelir ve sonucu belirsiz sayılır.
export const PTT_STALE_REGISTERING_MS = 5 * 60 * 1000;

export const PTT_RETURN_MESSAGE =
  "PTT_RETURNED: PTT hareketleri gönderinin iade edildiğini gösteriyor; teslim edildi sayılmadı ve hakediş yazılmadı. Yönetici incelemesi gerekiyor.";

export type PttTrackedStatus = "registered" | "tracking" | "delivered";

// Takip sonucunun gönderi durumuna çevrilmesi:
//   - delivered: TESALAN (teslim alan) dolu VE hiçbir hareket iade
//     göstermiyor. İade edilen gönderide TESALAN göndericiyi tutabilir;
//     o durumda teslim yazılmaz, satıcıya hakediş açılmaz.
//   - tracking: PTT gönderiyi fiziksel olarak işledi (en az bir hareket).
//   - registered: kayıt sorguda görünüyor ama henüz hareket yok (kabul öncesi).
export function pttTrackingOutcome(result: Pick<PttTrackingResult, "deliveredTo" | "events">): {
  providerStatus: PttTrackedStatus;
  returned: boolean;
} {
  const returned = pttTrackingIndicatesReturn(result.events);
  if (result.deliveredTo && !returned) return { providerStatus: "delivered", returned };
  if (result.events.length === 0) return { providerStatus: "registered", returned };
  return { providerStatus: "tracking", returned };
}

interface AttemptRow {
  providerStatus: string;
  providerRegisteredAt: Date | null;
  updatedAt: Date;
}

// registering/registration_pending satırında providerRegisteredAt, kabulEkle2
// denemesinin BAŞLADIĞI andır (claim yazar; başarıda kesinleşme anıyla
// değişir). Eski satırlarda boşsa updatedAt kullanılır.
export function pttAttemptStartedAt(row: AttemptRow): Date {
  return row.providerRegisteredAt ?? row.updatedAt;
}

export function isStaleRegistering(row: AttemptRow, now: Date): boolean {
  return row.providerStatus === "registering"
    && now.getTime() - pttAttemptStartedAt(row).getTime() >= PTT_STALE_REGISTERING_MS;
}

export function isPendingRegistrationExpired(row: AttemptRow, now: Date): boolean {
  return row.providerStatus === "registration_pending"
    && now.getTime() - pttAttemptStartedAt(row).getTime() >= PTT_PENDING_TIMEOUT_MS;
}

// PTT ön kaydı (registered, PTT henüz kabul etmedi) olan gönderinin PTT
// paketindeki kalemleri (in_ptt_package; alan verilmezse tüm kalemler) ya
// hepsi iptal edildiyse ya da başka bir kargoyla gönderildiyse ön kayıt
// PTT'den silinir. Güvenli koşul: iptal edilmemiş her paket kalemi kargoya
// verilmiş/teslim edilmiş olmalı ve HİÇBİRİ PTT ile (ya da taşıyıcısız)
// gönderilmemiş olmalı. Hâlâ hazırlanan bir paket kalemi varsa ön kayıt o
// kalem için kullanılabileceğinden dokunulmaz.
export function shouldReleasePttRegistration(
  items: ReadonlyArray<{ vendorStatus: string; trackingCarrier: string | null; inPttPackage?: boolean | null }>,
): boolean {
  // Paket kaydı olmayan (0102 öncesi / hiç işaretlenmemiş) gönderide tüm kalemler.
  const flagged = items.filter((item) => item.inPttPackage === true);
  const packageItems = flagged.length > 0 ? flagged : items;
  if (packageItems.length === 0) return false;
  const active = packageItems.filter((item) => item.vendorStatus !== "cancelled" && item.vendorStatus !== "refunded");
  // Paketteki her kalem iptal edildi: PTT'ye teslim edilecek bir şey kalmadı.
  if (active.length === 0) return true;
  return active.every((item) =>
    (item.vendorStatus === "shipped" || item.vendorStatus === "delivered")
    && Boolean(item.trackingCarrier?.trim())
    && !isPttCarrierName(item.trackingCarrier));
}

export interface PttPackageRow {
  quantity: number;
  weightGrams: number | null;
  widthCm: number | string | null;
  heightCm: number | string | null;
  lengthCm: number | string | null;
}

// Varsayılan paket (iptal edilmiş kalemler çağıran tarafta dışlanır):
//   ağırlık = Σ(birim gram × adet); bir kalemin ağırlığı yoksa null (satıcı girer).
//   desi    = max(1, ⌈Σ(en × boy × yükseklik × adet) / 3000 × 100⌉ / 100)
// Yani PTT'nin cm³/3000 desi formülü TOPLAM hacme uygulanır (istemcinin tek
// koli hesabıyla aynı yuvarlama, bkz. ptt.client.ts). Tek kalem tek adetse
// ölçüler aynen gönderilir (desi'yi istemci hesaplar); birden çok adette tek
// bir en/boy/yükseklik uydurulmaz, yalnız toplam hacmin desisi gider. Herhangi
// bir kalemin ölçüsü eksikse desi gönderilmez (PTT kabulde ölçer).
export function combinePackageRows(rows: readonly PttPackageRow[]): PttPackage | null {
  if (rows.length === 0) return null;
  let weightGrams = 0;
  let volumeCm3 = 0;
  let units = 0;
  let dimensionsComplete = true;
  for (const row of rows) {
    if (!row.weightGrams || row.weightGrams <= 0) return null;
    weightGrams += row.weightGrams * row.quantity;
    units += row.quantity;
    const width = Number(row.widthCm ?? 0);
    const height = Number(row.heightCm ?? 0);
    const length = Number(row.lengthCm ?? 0);
    if (width > 0 && height > 0 && length > 0) volumeCm3 += width * height * length * row.quantity;
    else dimensionsComplete = false;
  }
  if (!dimensionsComplete || volumeCm3 <= 0) return { weightGrams };
  if (rows.length === 1 && units === 1) {
    const [row] = rows;
    return { weightGrams, widthCm: Number(row!.widthCm), heightCm: Number(row!.heightCm), lengthCm: Number(row!.lengthCm) };
  }
  return { weightGrams, desi: pttDesiFromVolume(volumeCm3) };
}

// desi = max(1, ⌈cm³ / 3000 × 100⌉ / 100). cm³/30 yüzde-desi'dir; küçük
// epsilon, 3150/3000×100 = 105.00000000000001 gibi kayan nokta artığının bir
// üst kuruşa yuvarlanmasını önler.
export function pttDesiFromVolume(volumeCm3: number): number {
  return Math.max(1, Math.ceil(volumeCm3 / 30 - 1e-9) / 100);
}

// Satıcı ekranında gösterilecek PTT hatası: kayıtlarda/admin'de ham kod
// ("PTT_SOAP_FAULT: ...") kalır, satıcı ne olduğunu ve ne yapacağını
// anlatan Türkçe metni görür.
const PTT_SERVICE_DOWN_TEXT =
  "PTT servisine şu an ulaşılamıyor. Biraz sonra yeniden deneyebilir ya da ürünü başka bir kargo firmasıyla gönderebilirsiniz.";

export function pttErrorForSeller(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const text = raw.trim();
  const match = /^(PTT_[A-Z0-9_]+):\s*(.*)$/s.exec(text);
  const code = match?.[1] ?? null;
  const detail = (match?.[2] ?? text).trim();
  if (!code) return detail || null;
  if (code === "PTT_RETURNED") {
    return "PTT hareketleri gönderinin size iade edildiğini gösteriyor; ürün teslim edildi sayılmadı. Yönetim gönderiyi inceliyor.";
  }
  if (code === "PTT_PENDING_DELETED" || code === "PTT_PENDING_NOT_FOUND") return detail;
  if (code === "PTT_PENDING_DELETE_FAILED") {
    return "PTT kaydının sonucu henüz doğrulanamadı; çift barkod oluşmaması için bekleniyor ve otomatik olarak yeniden denenecek. Beklemek istemezseniz ürünü başka bir kargo firmasıyla gönderebilirsiniz.";
  }
  if (code === "PTT_RELEASE_FAILED") {
    return "PTT ön kaydı henüz silinemedi; sistem otomatik olarak yeniden deneyecek. Sizin bir işlem yapmanız gerekmiyor.";
  }
  if (code === "PTT_INTERRUPTED") return "PTT kayıt işlemi yarıda kaldı; sonuç PTT ile doğrulanıyor.";
  if (["PTT_AUTH_FAILED", "PTT_NOT_CONFIGURED", "PTT_HTTP_ERROR", "PTT_INVALID_XML", "PTT_INVALID_RESPONSE", "PTT_TIMEOUT", "PTT_UNKNOWN", "PTT_NETWORK_ERROR"].includes(code)) {
    return PTT_SERVICE_DOWN_TEXT;
  }
  if (code === "PTT_SOAP_FAULT" || code.startsWith("PTT_REGISTER_") || code.startsWith("PTT_DELETE_")) {
    return detail ? `PTT kaydı kabul etmedi: ${detail}` : "PTT kaydı kabul etmedi.";
  }
  // PTT_INVALID_* doğrulama hataları zaten Türkçe ve satıcıya yöneliktir.
  return detail || PTT_SERVICE_DOWN_TEXT;
}

// Takılan PTT gönderisi (satıcı/admin uyarısı): PTT gönderiyi taşıyor (ya da
// satıcı PTT ile kargoya verdi) ama N gündür teslim kaydı yok, takip uzun
// süredir sorgulanamıyor ya da kayıtta hata/iade var. Kanıt olmadan otomatik
// teslim YAPILMAZ; yönetici inceleyip gerekirse elle teslim eder. SQL karşılığı:
// delivery-confirmation.ts pttAttentionSql (aynı eşikler).
export const PTT_TRACKING_STALE_MS = 48 * 60 * 60 * 1000;

export type PttAttentionReason = "returned" | "error" | "no_delivery" | "tracking_stale";

export interface PttAttentionInput {
  provider: string | null;
  providerStatus: string | null;
  providerLastError: string | null;
  providerLastCheckedAt: Date | string | null;
  providerRegisteredAt: Date | string | null;
  shipmentShippedAt: Date | string | null;
  // Bu kalem PTT paketinde ve hâlâ açık (pending/processing/shipped) mı;
  // satıcı kalemi PTT ile kargoya verdi mi (vendorStatus shipped).
  itemInOpenPackage: boolean;
  itemShipped: boolean;
}

function toDate(value: Date | string | null): Date | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function pttAttentionReason(input: PttAttentionInput, now: Date, noDeliveryDays: number): PttAttentionReason | null {
  if (input.provider !== "ptt" || !input.itemInOpenPackage) return null;
  if (input.providerStatus === "registration_pending") return input.providerLastError ? "error" : null;
  if (input.providerStatus !== "registered" && input.providerStatus !== "tracking") return null;
  // Satıcı paketi PTT'ye vermedi ve PTT de kabul etmedi: geç kargo konusudur, takılma değil.
  if (input.providerStatus === "registered" && !input.itemShipped) return null;
  if (input.providerLastError?.startsWith("PTT_RETURNED")) return "returned";
  if (input.providerLastError) return "error";
  const since = toDate(input.shipmentShippedAt) ?? toDate(input.providerRegisteredAt);
  if (since && now.getTime() - since.getTime() >= noDeliveryDays * 24 * 60 * 60 * 1000) return "no_delivery";
  const checked = toDate(input.providerLastCheckedAt) ?? toDate(input.providerRegisteredAt);
  if (!checked || now.getTime() - checked.getTime() >= PTT_TRACKING_STALE_MS) return "tracking_stale";
  return null;
}

export function pttAttentionMessageForSeller(reason: PttAttentionReason, noDeliveryDays: number): string {
  switch (reason) {
    case "returned":
      return "PTT hareketleri gönderinin iade edildiğini gösteriyor. Yönetim inceliyor; ürün size geri ulaşırsa bize Mesajlar > Yönetimle Mesajlaşma'dan yazın.";
    case "error":
      return "PTT kaydında bir sorun var; yönetim inceliyor. Gerekirse sizinle iletişime geçeceğiz.";
    case "no_delivery":
      return `PTT ${noDeliveryDays} gündür teslim kaydı göndermedi. Yönetim gönderiyi inceliyor; teslim belgelenirse ürün teslim edildi sayılır.`;
    case "tracking_stale":
      return "PTT takip bilgisi bir süredir alınamıyor. Yönetim inceliyor; teslim kaydı gelince ürün otomatik olarak teslim edildi işaretlenir.";
  }
}
