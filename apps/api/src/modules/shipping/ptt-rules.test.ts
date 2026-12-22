import { describe, expect, it } from "vitest";
import {
  combinePackageRows,
  isPendingRegistrationExpired,
  isStaleRegistering,
  PTT_PENDING_TIMEOUT_MS,
  PTT_RETURN_MESSAGE,
  PTT_STALE_REGISTERING_MS,
  pttAttentionMessageForSeller,
  pttAttentionReason,
  pttErrorForSeller,
  pttTrackingOutcome,
  shouldReleasePttRegistration,
} from "./ptt-rules";

const event = (sequence: number, description: string, date = "05/12/2026 10:00") => ({
  sequence, statusId: null, description, location: "ANKARA", date,
});

describe("PTT takip sonucu -> gönderi durumu", () => {
  it("TESALAN dolu ve iade yoksa teslim edildi", () => {
    expect(pttTrackingOutcome({
      deliveredTo: "AYŞE YILMAZ",
      events: [event(1, "KABUL EDİLDİ"), event(2, "ALICISINA TESLİM EDİLDİ")],
    })).toEqual({ providerStatus: "delivered", returned: false });
  });

  it("iade edilen gönderide TESALAN dolu olsa da teslim yazmaz, iadeyi işaretler", () => {
    for (const events of [
      [event(1, "KABUL EDİLDİ"), event(2, "ALICI ADRESTE YOK"), event(3, "İADE EDİLDİ"), event(4, "GÖNDERİCİYE TESLİM EDİLDİ")],
      [event(1, "KABUL EDILDI"), event(2, "IADE - GONDERICIYE TESLIM EDILDI")],
    ]) {
      expect(pttTrackingOutcome({ deliveredTo: "GÜLÜM ŞALIM MAĞAZA", events })).toEqual({ providerStatus: "tracking", returned: true });
    }
  });

  it("hareket varsa tracking, kayıt görünüp hiç hareket yoksa (kabul öncesi) registered", () => {
    expect(pttTrackingOutcome({ deliveredTo: null, events: [event(1, "KABUL EDİLDİ")] }))
      .toEqual({ providerStatus: "tracking", returned: false });
    expect(pttTrackingOutcome({ deliveredTo: null, events: [] })).toEqual({ providerStatus: "registered", returned: false });
  });
});

describe("belirsiz PTT kaydının süresi", () => {
  const startedAt = new Date("2026-12-22T08:00:00.000Z");
  const row = (providerStatus: string, providerRegisteredAt: Date | null = startedAt) => ({
    providerStatus,
    providerRegisteredAt,
    updatedAt: new Date("2026-12-22T09:30:00.000Z"),
  });

  it("registration_pending 2 saat dolunca süresi geçmiş sayılır", () => {
    expect(PTT_PENDING_TIMEOUT_MS).toBe(2 * 60 * 60 * 1000);
    const almost = new Date(startedAt.getTime() + PTT_PENDING_TIMEOUT_MS - 1);
    const due = new Date(startedAt.getTime() + PTT_PENDING_TIMEOUT_MS);
    expect(isPendingRegistrationExpired(row("registration_pending"), almost)).toBe(false);
    expect(isPendingRegistrationExpired(row("registration_pending"), due)).toBe(true);
    expect(isPendingRegistrationExpired(row("registered"), due)).toBe(false);
  });

  it("deneme anı yoksa updatedAt'e düşer", () => {
    const due = new Date(new Date("2026-12-22T09:30:00.000Z").getTime() + PTT_PENDING_TIMEOUT_MS);
    expect(isPendingRegistrationExpired(row("registration_pending", null), new Date(due.getTime() - 1))).toBe(false);
    expect(isPendingRegistrationExpired(row("registration_pending", null), due)).toBe(true);
  });

  it("5 dakikadan eski registering satırı bayattır (süreç çağrı ortasında öldü)", () => {
    expect(PTT_STALE_REGISTERING_MS).toBe(5 * 60 * 1000);
    expect(isStaleRegistering(row("registering"), new Date(startedAt.getTime() + 60_000))).toBe(false);
    expect(isStaleRegistering(row("registering"), new Date(startedAt.getTime() + PTT_STALE_REGISTERING_MS))).toBe(true);
    expect(isStaleRegistering(row("registration_pending"), new Date(startedAt.getTime() + PTT_STALE_REGISTERING_MS))).toBe(false);
  });
});

describe("başka kargoyla gönderilen PTT ön kaydı", () => {
  it("iptal edilmemiş bütün kalemler PTT dışı kargoyla gönderildiyse ön kayıt silinir", () => {
    expect(shouldReleasePttRegistration([
      { vendorStatus: "shipped", trackingCarrier: "Aras Kargo" },
      { vendorStatus: "delivered", trackingCarrier: "Yurtiçi Kargo" },
      { vendorStatus: "cancelled", trackingCarrier: null },
    ])).toBe(true);
  });

  it("hâlâ hazırlanan, PTT ile ya da taşıyıcısız gönderilen kalem varsa dokunmaz", () => {
    expect(shouldReleasePttRegistration([
      { vendorStatus: "shipped", trackingCarrier: "Aras Kargo" },
      { vendorStatus: "processing", trackingCarrier: null },
    ])).toBe(false);
    expect(shouldReleasePttRegistration([
      { vendorStatus: "shipped", trackingCarrier: "Aras Kargo" },
      { vendorStatus: "shipped", trackingCarrier: "PTT Kargo" },
    ])).toBe(false);
    expect(shouldReleasePttRegistration([{ vendorStatus: "shipped", trackingCarrier: " " }])).toBe(false);
    expect(shouldReleasePttRegistration([])).toBe(false);
  });

  it("paketteki bütün kalemler iptal edildiyse ön kayıt silinir (bölünmüş sipariş)", () => {
    expect(shouldReleasePttRegistration([{ vendorStatus: "cancelled", trackingCarrier: null }])).toBe(true);
    expect(shouldReleasePttRegistration([
      { vendorStatus: "cancelled", trackingCarrier: "PTT Kargo", inPttPackage: true },
      // Pakete hiç girmemiş, hâlâ hazırlanan kalem ön kaydı tutmaz.
      { vendorStatus: "pending", trackingCarrier: null, inPttPackage: false },
    ])).toBe(true);
  });

  it("paket kaydı varsa yalnız paketteki kalemlere bakar", () => {
    expect(shouldReleasePttRegistration([
      { vendorStatus: "processing", trackingCarrier: "PTT Kargo", inPttPackage: true },
      { vendorStatus: "cancelled", trackingCarrier: null, inPttPackage: true },
      { vendorStatus: "shipped", trackingCarrier: "Aras Kargo", inPttPackage: false },
    ])).toBe(false);
    expect(shouldReleasePttRegistration([
      { vendorStatus: "shipped", trackingCarrier: "Aras Kargo", inPttPackage: true },
      { vendorStatus: "cancelled", trackingCarrier: null, inPttPackage: true },
      { vendorStatus: "pending", trackingCarrier: null, inPttPackage: false },
    ])).toBe(true);
  });
});

describe("varsayılan PTT paketi", () => {
  const row = (quantity: number, weightGrams: number | null, dims: [string, string, string] | null) => ({
    quantity,
    weightGrams,
    widthCm: dims?.[0] ?? null,
    heightCm: dims?.[1] ?? null,
    lengthCm: dims?.[2] ?? null,
  });

  it("tek kalem tek adette ölçüleri aynen gönderir", () => {
    expect(combinePackageRows([row(1, 850, ["20.0", "10.0", "30.0"])]))
      .toEqual({ weightGrams: 850, widthCm: 20, heightCm: 10, lengthCm: 30 });
  });

  it("birden çok adet/kalemde ağırlığı toplar ve desiyi toplam hacimden hesaplar", () => {
    // Σ hacim = 2 × (20×10×30) + 1 × (40×30×10) = 12000 + 12000 = 24000 cm³ → 24000/3000 = 8 desi
    expect(combinePackageRows([row(2, 500, ["20", "10", "30"]), row(1, 1200, ["40", "30", "10"])]))
      .toEqual({ weightGrams: 2200, desi: 8 });
    // 3 × (10×10×10) = 3000 cm³ → 1 desi; 2 × (15×15×7) = 3150 → 1.05 desi (yukarı yuvarlanır)
    expect(combinePackageRows([row(3, 100, ["10", "10", "10"])])).toEqual({ weightGrams: 300, desi: 1 });
    expect(combinePackageRows([row(2, 100, ["15", "15", "7"])])).toEqual({ weightGrams: 200, desi: 1.05 });
    // Küçük paketlerde en az 1 desi.
    expect(combinePackageRows([row(2, 100, ["5", "5", "5"])])).toEqual({ weightGrams: 200, desi: 1 });
  });

  it("bir kalemin ölçüsü eksikse desi göndermez, ağırlığı eksikse paket üretmez", () => {
    expect(combinePackageRows([row(1, 500, ["20", "10", "30"]), row(1, 300, null)])).toEqual({ weightGrams: 800 });
    expect(combinePackageRows([row(1, 500, ["20", "10", "30"]), row(1, null, ["20", "10", "30"])])).toBeNull();
    expect(combinePackageRows([])).toBeNull();
  });
});

describe("satıcıya gösterilen PTT hatası", () => {
  it("ham kodları anlaşılır Türkçeye çevirir", () => {
    expect(pttErrorForSeller(null)).toBeNull();
    expect(pttErrorForSeller("PTT_SOAP_FAULT: Alici il adi bulunamadi")).toBe("PTT kaydı kabul etmedi: Alici il adi bulunamadi");
    expect(pttErrorForSeller(PTT_RETURN_MESSAGE)).toContain("iade edildiğini");
    expect(pttErrorForSeller(PTT_RETURN_MESSAGE)).not.toContain("PTT_RETURNED");
    expect(pttErrorForSeller("PTT_AUTH_FAILED: Şifre hatalı")).toContain("başka bir kargo firmasıyla");
    expect(pttErrorForSeller("PTT_RELEASE_FAILED: Ürün başka kargoyla gönderildi ...")).toContain("otomatik olarak yeniden");
    expect(pttErrorForSeller("PTT_PENDING_DELETED: Sonucu belirsiz kalan PTT kaydı silindi.")).toBe("Sonucu belirsiz kalan PTT kaydı silindi.");
    expect(pttErrorForSeller("PTT_INVALID_PHONE: Telefon numarası PTT için başında 0 olmadan 10 hane olmalı")).toBe("Telefon numarası PTT için başında 0 olmadan 10 hane olmalı");
  });
});

describe("takılan PTT gönderisi", () => {
  const now = new Date("2026-12-22T12:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  const base = {
    provider: "ptt",
    providerStatus: "tracking",
    providerLastError: null,
    providerLastCheckedAt: new Date(now.getTime() - 60_000),
    providerRegisteredAt: new Date(now.getTime() - 2 * day),
    shipmentShippedAt: new Date(now.getTime() - 2 * day),
    itemInOpenPackage: true,
    itemShipped: true,
  };

  it("normal seyirdeki gönderiyi işaretlemez", () => {
    expect(pttAttentionReason(base, now, 10)).toBeNull();
  });

  it("N gündür teslim yoksa, takip sorgulanamıyorsa ya da hata/iade varsa işaretler", () => {
    expect(pttAttentionReason({ ...base, shipmentShippedAt: new Date(now.getTime() - 11 * day) }, now, 10)).toBe("no_delivery");
    expect(pttAttentionReason({ ...base, providerLastCheckedAt: new Date(now.getTime() - 3 * day) }, now, 10)).toBe("tracking_stale");
    expect(pttAttentionReason({ ...base, providerLastError: PTT_RETURN_MESSAGE }, now, 10)).toBe("returned");
    expect(pttAttentionReason({ ...base, providerStatus: "registration_pending", providerLastError: "PTT_PENDING_DELETE_FAILED: x" }, now, 10)).toBe("error");
  });

  it("satıcı paketi vermediyse (yalnız ön kayıt) ya da kalem pakette değilse işaretlemez", () => {
    expect(pttAttentionReason({ ...base, providerStatus: "registered", itemShipped: false, shipmentShippedAt: null, providerRegisteredAt: new Date(now.getTime() - 20 * day) }, now, 10)).toBeNull();
    expect(pttAttentionReason({ ...base, itemInOpenPackage: false, shipmentShippedAt: new Date(now.getTime() - 20 * day) }, now, 10)).toBeNull();
  });

  it("satıcıya ne olduğunu ve yönetimin incelediğini söyler", () => {
    expect(pttAttentionMessageForSeller("no_delivery", 10)).toContain("10 gündür");
    expect(pttAttentionMessageForSeller("tracking_stale", 10)).toContain("Yönetim inceliyor");
  });
});
