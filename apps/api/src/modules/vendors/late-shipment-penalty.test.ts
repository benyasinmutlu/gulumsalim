import { describe, expect, it } from "vitest";
import { effectiveShippedAt, isShipmentLate, latePenaltyAmount, latePenaltyTexts, LATE_SHIPMENT_PENALTY_PERCENT } from "./late-shipment-penalty";

const ist = (iso: string) => new Date(`${iso}+03:00`);

describe("late shipment penalty", () => {
  it("is 25% of the vendor's sale value (line total minus vendor-funded campaign share), rounded to kuruş", () => {
    expect(LATE_SHIPMENT_PENALTY_PERCENT).toBe(25);
    expect(latePenaltyAmount("250.00", "50.00")).toBe("50.00");
    expect(latePenaltyAmount("149.90", null)).toBe("37.48"); // 37.475 → 37.48
    expect(latePenaltyAmount("149.90", "0.00")).toBe("37.48");
    expect(latePenaltyAmount("0.01", null)).toBe("0.00");
    // Satıcı kampanyası kalemi tamamen karşıladıysa ceza tabanı 0, asla negatif değil.
    expect(latePenaltyAmount("10.00", "15.00")).toBe("0.00");
  });

  // Eskiden paid_amount kullanılıyordu: v1 sepette kargo payı (sipariş 44:
  // 200 TL kalem, 259.90 TL tahsilat) cezayı şişiriyor, platformun kuponu
  // cezayı düşürüyordu. Taban artık yalnız kalem toplamı - satıcı payıdır.
  it("ignores the shipping share and platform coupons that the old paid-amount base carried", () => {
    expect(latePenaltyAmount("200.00", "0.00")).toBe("50.00"); // 259.90 * %25 = 64.98 DEĞİL
  });

  it("is not late before the 48 business-hour deadline", () => {
    const paidAt = ist("2026-12-07T10:00:00"); // Pazartesi → son tarih Çarşamba 10:00
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-09T09:59:00"))).toBe(false);
  });

  it("is late after the deadline when not shipped", () => {
    const paidAt = ist("2026-12-07T10:00:00");
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-09T10:01:00"))).toBe(true);
  });

  it("is late when shipped after the deadline, not when shipped in time", () => {
    const paidAt = ist("2026-12-07T10:00:00");
    const now = ist("2026-12-12T10:00:00");
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-10T08:00:00") }, now)).toBe(true);
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-09T09:00:00") }, now)).toBe(false);
  });

  it("weekends do not count: paid Friday 18:00, shipped Tuesday 17:00 is on time", () => {
    const paidAt = ist("2026-12-04T18:00:00"); // Cuma → son tarih Salı 18:00
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-08T17:00:00") }, ist("2026-12-10T00:00:00"))).toBe(false);
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-08T17:59:00"))).toBe(false);
    expect(isShipmentLate({ paidAt, shippedAt: null }, ist("2026-12-08T18:01:00"))).toBe(true);
  });
});

describe("PTT kabul anı (effectiveShippedAt)", () => {
  const now = ist("2026-12-12T10:00:00");
  const kabul = { sequence: 1, statusId: null, description: "KABUL EDİLDİ", location: "ANKARA", date: "08/12/2026 16:30" };
  const dagitim = { sequence: 2, statusId: null, description: "DAĞITIMA ÇIKARILDI", location: "İSTANBUL", date: "10/12/2026 09:00" };

  it("satıcı hiç 'kargoya verildi' demediyse PTT kabul anını kullanır", () => {
    expect(effectiveShippedAt({ shippedAt: null, shipmentProvider: "ptt", providerEvents: [kabul, dagitim] }, now))
      .toEqual(ist("2026-12-08T16:30:00"));
  });

  it("PTT kabulü satıcının tıklamasından önceyse PTT kabulünü, sonraysa tıklamayı kullanır", () => {
    const lateClick = ist("2026-12-10T11:00:00");
    expect(effectiveShippedAt({ shippedAt: lateClick, shipmentProvider: "ptt", providerEvents: [kabul] }, now))
      .toEqual(ist("2026-12-08T16:30:00"));
    const earlyClick = ist("2026-12-08T09:00:00");
    expect(effectiveShippedAt({ shippedAt: earlyClick, shipmentProvider: "ptt", providerEvents: [kabul] }, now)).toEqual(earlyClick);
  });

  it("PTT dışı gönderide ya da hareket yokken satıcının tıklamasını kullanır", () => {
    const click = ist("2026-12-10T11:00:00");
    expect(effectiveShippedAt({ shippedAt: click, shipmentProvider: null, providerEvents: [kabul] }, now)).toEqual(click);
    expect(effectiveShippedAt({ shippedAt: click, shipmentProvider: "ptt", providerEvents: [] }, now)).toEqual(click);
    expect(effectiveShippedAt({ shippedAt: null, shipmentProvider: "ptt", providerEvents: null }, now)).toBeNull();
  });

  it("zamanında PTT'ye verilip sisteme geç işlenen kalem geç sayılmaz", () => {
    const paidAt = ist("2026-12-07T10:00:00"); // son tarih Çarşamba 2026-12-09 10:00
    const shippedAt = effectiveShippedAt({ shippedAt: ist("2026-12-10T11:00:00"), shipmentProvider: "ptt", providerEvents: [kabul] }, now);
    expect(isShipmentLate({ paidAt, shippedAt }, now)).toBe(false);
    expect(isShipmentLate({ paidAt, shippedAt: ist("2026-12-10T11:00:00") }, now)).toBe(true);
  });
});

describe("latePenaltyTexts", () => {
  const deadline = new Date("2026-12-09T07:00:00.000Z");

  it("names the sale-value base instead of the item total", () => {
    const texts = latePenaltyTexts({ orderNumber: "GS-1", productName: "Şal", deadline, amount: "25.00", shippedLate: false });
    expect(texts.reason).toContain("satış değerinin (ürün tutarı - satıcı kampanya payı) %25'i");
    expect(texts.reason).not.toContain("Kalem tutarının");
    expect(texts.notification).toContain("lütfen en kısa sürede kargolayın");
  });

  it("does not ask to ship an item that was already shipped late", () => {
    const texts = latePenaltyTexts({ orderNumber: "GS-1", productName: "Şal", deadline, amount: "25.00", shippedLate: true });
    expect(texts.notification).not.toContain("kargolayın");
    expect(texts.notification).toContain("sonra kargoya verildiği için");
    expect(texts.reason).toContain("geç kargolandı");
  });
});
