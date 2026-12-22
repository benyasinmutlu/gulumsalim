import { describe, expect, it } from "vitest";
import {
  autoConfirmCutoff,
  autoDeliveryDueAt,
  deliveryModeOf,
  isCustomerDeliveryConfirmable,
  isPttCarrierName,
  isPttReturnEvent,
  isPttTrackedShipment,
  parsePttDate,
  pttDeliveryDate,
  pttHandoverDate,
  pttTrackingIndicatesReturn,
  sellerDeliveryBlockedMessage,
} from "./delivery-rules";

const event = (sequence: number, description: string, date: string | null) => ({
  sequence, statusId: null, description, location: "ANKARA", date,
});

describe("PTT takibi kapsamı", () => {
  it("yalnız barkodu oluşmuş PTT gönderisini PTT ile takip edilen sayar", () => {
    for (const status of ["registered", "tracking", "delivered"]) {
      expect(isPttTrackedShipment("ptt", status)).toBe(true);
      expect(deliveryModeOf("ptt", status)).toBe("ptt");
    }
    for (const status of ["not_registered", "registering", "registration_pending", "registration_failed", "cancelled"]) {
      expect(isPttTrackedShipment("ptt", status)).toBe(false);
    }
    expect(isPttTrackedShipment(null, "tracking")).toBe(false);
    expect(isPttTrackedShipment(null, null)).toBe(false);
    expect(deliveryModeOf(null, null)).toBe("customer_or_auto");
  });

  it("PTT kabul etmeden başka kargoyla gönderilen kalemde PTT bekleme kuralını kaldırır", () => {
    expect(isPttCarrierName("PTT Kargo")).toBe(true);
    expect(isPttCarrierName("ptt")).toBe(true);
    expect(isPttCarrierName("Aras Kargo")).toBe(false);
    expect(isPttCarrierName(null)).toBe(false);
    // Ön kayıt (registered) + başka kargo: müşteri onayı / otomatik onay.
    expect(isPttTrackedShipment("ptt", "registered", "Aras Kargo")).toBe(false);
    expect(deliveryModeOf("ptt", "registered", "Yurtiçi Kargo")).toBe("customer_or_auto");
    // Ön kayıt + PTT ya da taşıyıcı henüz yok: PTT bekleme kuralı sürer.
    expect(isPttTrackedShipment("ptt", "registered", "PTT Kargo")).toBe(true);
    expect(isPttTrackedShipment("ptt", "registered", null)).toBe(true);
    expect(isPttTrackedShipment("ptt", "registered")).toBe(true);
    // PTT gönderiyi kabul ettiyse PTT kaydı belirleyicidir.
    expect(isPttTrackedShipment("ptt", "tracking", "Aras Kargo")).toBe(true);
    expect(isPttTrackedShipment("ptt", "delivered", "Aras Kargo")).toBe(true);
  });

  it("satıcıya PTT ve diğer kargolar için ayrı, açıklayıcı ret mesajı verir", () => {
    expect(sellerDeliveryBlockedMessage(true, 10)).toContain("PTT");
    const other = sellerDeliveryBlockedMessage(false, 10);
    expect(other).toContain("Teslim aldım");
    expect(other).toContain("10 gün");
  });
});

describe("müşteri teslim onayı", () => {
  const base = { paymentStatus: "paid", vendorStatus: "shipped", shipmentProvider: null, shipmentProviderStatus: "not_registered" };

  it("ödenmiş, kargodaki, PTT dışı kalemde açıktır", () => {
    expect(isCustomerDeliveryConfirmable(base)).toBe(true);
    expect(isCustomerDeliveryConfirmable({ ...base, shipmentProviderStatus: null })).toBe(true);
  });

  it("kargoda olmayan, ödenmemiş ya da PTT ile takip edilen kalemde kapalıdır", () => {
    for (const vendorStatus of ["pending", "processing", "delivered", "cancelled", "refunded"]) {
      expect(isCustomerDeliveryConfirmable({ ...base, vendorStatus })).toBe(false);
    }
    expect(isCustomerDeliveryConfirmable({ ...base, paymentStatus: "pending" })).toBe(false);
    expect(isCustomerDeliveryConfirmable({ ...base, shipmentProvider: "ptt", shipmentProviderStatus: "tracking" })).toBe(false);
  });

  it("PTT ön kaydı varken başka kargoyla gönderilen kalemde açıktır", () => {
    const registered = { ...base, shipmentProvider: "ptt", shipmentProviderStatus: "registered" };
    expect(isCustomerDeliveryConfirmable({ ...registered, trackingCarrier: "MNG Kargo" })).toBe(true);
    expect(isCustomerDeliveryConfirmable({ ...registered, trackingCarrier: "PTT Kargo" })).toBe(false);
  });
});

describe("otomatik teslim süresi", () => {
  const now = new Date("2026-12-15T09:00:00.000Z");

  it("eşik, şimdiden tam N gün öncesidir", () => {
    expect(autoConfirmCutoff(now, 10).toISOString()).toBe("2026-12-05T09:00:00.000Z");
  });

  it("kargoya verilişten N gün sonrasını gösterir; PTT ve kargoda olmayan kalemde yoktur", () => {
    const shippedAt = "2026-12-01T10:30:00.000Z";
    expect(autoDeliveryDueAt({ vendorStatus: "shipped", shippedAt, pttTracked: false, days: 10 })?.toISOString())
      .toBe("2026-12-11T10:30:00.000Z");
    expect(autoDeliveryDueAt({ vendorStatus: "shipped", shippedAt, pttTracked: true, days: 10 })).toBeNull();
    expect(autoDeliveryDueAt({ vendorStatus: "delivered", shippedAt, pttTracked: false, days: 10 })).toBeNull();
    expect(autoDeliveryDueAt({ vendorStatus: "shipped", shippedAt: null, pttTracked: false, days: 10 })).toBeNull();
  });
});

describe("PTT teslim tarihi", () => {
  const now = new Date("2026-12-15T09:00:00.000Z");

  it("gg/aa/yyyy SS:dd biçimini İstanbul saatiyle okur", () => {
    expect(parsePttDate("09/12/2026 14:35")?.toISOString()).toBe("2026-12-09T11:35:00.000Z");
    expect(parsePttDate("09.12.2026 14:35:20")?.toISOString()).toBe("2026-12-09T11:35:20.000Z");
    expect(parsePttDate("2026-12-09T14:35:00")?.toISOString()).toBe("2026-12-09T11:35:00.000Z");
  });

  it("saat yoksa günün sonunu kullanır (müşterinin cayma süresi kısalmasın)", () => {
    expect(parsePttDate("09/12/2026")?.toISOString()).toBe("2026-12-09T20:59:59.999Z");
  });

  it("okunamayan ya da takvimde olmayan tarihi reddeder", () => {
    expect(parsePttDate("31/02/2026")).toBeNull();
    expect(parsePttDate("bugün")).toBeNull();
    expect(parsePttDate("")).toBeNull();
    expect(parsePttDate(null)).toBeNull();
  });

  it("teslim hareketinin tarihini seçer, 'teslim edilemedi' denemesini saymaz", () => {
    const events = [
      event(1, "Kabul Edildi", "05/12/2026 10:00"),
      event(2, "ALICISINA TESLİM EDİLEMEDİ", "08/12/2026 11:00"),
      event(3, "Alıcısına Teslim Edildi", "09/12/2026 14:35"),
      event(4, "Bilgi güncellendi", "10/12/2026 09:00"),
    ];
    expect(pttDeliveryDate(events, now).toISOString()).toBe("2026-12-09T11:35:00.000Z");
  });

  it("sıra numarasına göre en son teslim hareketini alır", () => {
    const events = [
      event(5, "TESLİM EDİLDİ", "11/12/2026 16:00"),
      event(2, "Teslim edildi", "08/12/2026 11:00"),
    ];
    expect(pttDeliveryDate(events, now).toISOString()).toBe("2026-12-11T13:00:00.000Z");
  });

  it("teslim açıklaması yoksa en son hareketi, tarih okunamazsa ya da gelecekteyse şimdiyi kullanır", () => {
    expect(pttDeliveryDate([event(1, "Kabul", "05/12/2026 10:00"), event(2, "Dağıtımda", "06/12/2026 12:00")], now).toISOString())
      .toBe("2026-12-06T09:00:00.000Z");
    expect(pttDeliveryDate([event(1, "Teslim edildi", null)], now)).toEqual(now);
    expect(pttDeliveryDate([event(1, "Teslim edildi", "20/12/2026 10:00")], now)).toEqual(now);
    expect(pttDeliveryDate([], now)).toEqual(now);
    expect(pttDeliveryDate(null, now)).toEqual(now);
  });

  it("bugün saatsiz teslimde günün sonu gelecekte kalır ve şimdiye çekilir", () => {
    expect(pttDeliveryDate([event(1, "Teslim edildi", "15/12/2026")], now)).toEqual(now);
  });

  it("göndericiye iade teslimini alıcıya teslim saymaz; ASCII büyük harfli metni de tanır", () => {
    const returned = [
      event(1, "KABUL EDİLDİ", "05/12/2026 10:00"),
      event(2, "Alıcısına Teslim Edildi", "06/12/2026 12:00"),
      event(3, "İADE - GÖNDERİCİYE TESLİM EDİLDİ", "12/12/2026 15:00"),
    ];
    expect(pttDeliveryDate(returned, now).toISOString()).toBe("2026-12-06T09:00:00.000Z");
    expect(pttDeliveryDate([event(1, "TESLIM EDILDI", "09/12/2026 14:35")], now).toISOString()).toBe("2026-12-09T11:35:00.000Z");
  });
});

describe("PTT iade tespiti", () => {
  it("iade ve göndericiye hareketlerini Türkçe ya da ASCII yazımla tanır", () => {
    for (const description of ["İADE EDİLDİ", "IADE EDILDI", "Göndericiye iade", "GONDERICIYE TESLIM EDILDI", "İade Sürecinde"]) {
      expect(isPttReturnEvent({ description })).toBe(true);
    }
    for (const description of ["KABUL EDİLDİ", "Alıcısına Teslim Edildi", "Dağıtıma çıkarıldı", "TESLİM EDİLEMEDİ"]) {
      expect(isPttReturnEvent({ description })).toBe(false);
    }
  });

  it("İADELİ hizmet adını (İADELİ TAAHHÜTLÜ) iade saymaz", () => {
    for (const description of ["İADELİ TAAHHÜTLÜ KABUL EDİLDİ", "IADELI TAAHHUTLU GONDERI TESLIM EDILDI", "Kabul (İadeli Taahhütlü)"]) {
      expect(isPttReturnEvent({ description })).toBe(false);
    }
    const events = [event(1, "İADELİ TAAHHÜTLÜ KABUL EDİLDİ", "05/12/2026 10:00"), event(2, "Alıcısına Teslim Edildi", "07/12/2026 12:00")];
    expect(pttTrackingIndicatesReturn(events)).toBe(false);
    // Gerçek iade hareketi yine yakalanır.
    expect(isPttReturnEvent({ description: "İADELİ TAAHHÜTLÜ - GÖNDERİCİYE İADE EDİLDİ" })).toBe(true);
  });

  it("hareket listesinde tek bir iade hareketi gönderiyi iade sayar", () => {
    const delivered = [event(1, "Kabul Edildi", "05/12/2026 10:00"), event(2, "Alıcısına Teslim Edildi", "07/12/2026 12:00")];
    expect(pttTrackingIndicatesReturn(delivered)).toBe(false);
    expect(pttTrackingIndicatesReturn([...delivered.slice(0, 1), event(2, "Alıcı adreste yok - iade", "07/12/2026 12:00")])).toBe(true);
    expect(pttTrackingIndicatesReturn([])).toBe(false);
    expect(pttTrackingIndicatesReturn(null)).toBe(false);
  });
});

describe("PTT'nin paketi teslim aldığı an", () => {
  const now = new Date("2026-12-15T09:00:00.000Z");

  it("saatsiz tarihi startOfDay ile günün başı okur", () => {
    expect(parsePttDate("09/12/2026", "startOfDay")?.toISOString()).toBe("2026-12-08T21:00:00.000Z");
    expect(parsePttDate("09/12/2026 14:35", "startOfDay")?.toISOString()).toBe("2026-12-09T11:35:00.000Z");
  });

  it("kabul hareketini, yoksa en erken hareketi seçer; gelecekteki ve okunamayan tarihleri yok sayar", () => {
    const events = [
      event(1, "Bilgi alındı", "04/12/2026 08:00"),
      event(2, "KABUL EDİLDİ", "05/12/2026 10:00"),
      event(3, "Dağıtımda", "06/12/2026 12:00"),
    ];
    expect(pttHandoverDate(events, now)?.toISOString()).toBe("2026-12-05T07:00:00.000Z");
    expect(pttHandoverDate([event(2, "Dağıtımda", "06/12/2026 12:00"), event(1, "Transfer", "05/12/2026")], now)?.toISOString())
      .toBe("2026-12-04T21:00:00.000Z");
    expect(pttHandoverDate([event(1, "Kabul", "20/12/2026 10:00"), event(2, "Kabul", null)], now)).toBeNull();
    expect(pttHandoverDate([], now)).toBeNull();
    expect(pttHandoverDate(null, now)).toBeNull();
  });
});

describe("PTT paketine girmemiş kalem (bölünmüş sipariş, 0102)", () => {
  it("PTT gönderiyi taşısa da PTT ile takip edilmez; müşteri onaylar ya da otomatik teslim edilir", () => {
    expect(isPttTrackedShipment("ptt", "tracking", "Aras Kargo", false)).toBe(false);
    expect(isPttTrackedShipment("ptt", "tracking", "Aras Kargo", true)).toBe(true);
    expect(isPttTrackedShipment("ptt", "tracking", "Aras Kargo")).toBe(true);
    expect(isCustomerDeliveryConfirmable({
      paymentStatus: "paid",
      vendorStatus: "shipped",
      shipmentProvider: "ptt",
      shipmentProviderStatus: "delivered",
      trackingCarrier: "Aras Kargo",
      inPttPackage: false,
    })).toBe(true);
  });
});
