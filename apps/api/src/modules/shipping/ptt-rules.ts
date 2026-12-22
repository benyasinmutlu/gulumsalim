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

// PTT ön kaydı (registered, PTT henüz kabul etmedi) olan gönderinin kalemleri
// başka bir kargoyla gönderildiyse ön kayıt PTT'den silinir. Güvenli koşul:
// iptal edilmemiş her kalem kargoya verilmiş/teslim edilmiş olmalı ve HİÇBİRİ
// PTT ile (ya da taşıyıcısız) gönderilmemiş olmalı. Hâlâ hazırlanan bir kalem
// varsa ön kayıt o kalem için kullanılabileceğinden dokunulmaz.
export function shouldReleasePttRegistration(items: ReadonlyArray<{ vendorStatus: string; trackingCarrier: string | null }>): boolean {
  const active = items.filter((item) => item.vendorStatus !== "cancelled" && item.vendorStatus !== "refunded");
  if (active.length === 0) return false;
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
