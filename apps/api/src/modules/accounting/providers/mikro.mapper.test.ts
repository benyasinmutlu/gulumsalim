import { describe, expect, it } from "vitest";
import type { AccountingOutboxEvent } from "../accounting.provider";
import { mikroCariSuffix, mikroRef, planMikroEvent, splitVat, type MikroMapperConfig } from "./mikro.mapper";

const config: MikroMapperConfig = {
  kdvOrani: 20,
  tutarlarKdvDahil: true,
  hizmet: { komisyon: "HZM-KOM", yapayZeka: "HZM-AI", ceza: "HZM-CEZA" },
  cezaModu: "gonderme",
  urunSatisModu: "satici_keser",
  odemeModu: "gonderme",
};

function event(eventType: AccountingOutboxEvent["eventType"], payload: unknown): AccountingOutboxEvent {
  return { id: 1, eventType, aggregateType: "order_item", aggregateId: 1, orderId: 10, vendorId: 7, idempotencyKey: `${eventType}:1`, payload, attempts: 0, createdAt: new Date() };
}

const delivered = {
  orderItemId: 55,
  orderId: 10,
  vendorId: 7,
  deliveredAt: "2026-12-14T08:00:00.000Z",
  total: "1000.00",
  paidAmount: "1000.00",
  commissionRate: "10.00",
  grossAmount: "1000.00",
  commissionAmount: "100.00",
  netAmount: "900.00",
  currency: "TRY",
};

describe("splitVat", () => {
  it("splits a VAT-inclusive amount so that net + vat equals the gross to the kuruş", () => {
    expect(splitVat("120.00", 20, true)).toEqual({ net: "100.00", vat: "20.00", gross: "120.00" });
    expect(splitVat("100.00", 20, true)).toEqual({ net: "83.33", vat: "16.67", gross: "100.00" });
    expect(splitVat("0.01", 20, true)).toEqual({ net: "0.01", vat: "0.00", gross: "0.01" });
    for (const amount of ["0.05", "1.99", "33.33", "999999.99", "12.35"]) {
      const { net, vat, gross } = splitVat(amount, 20, true);
      expect(Math.round(Number(net) * 100) + Math.round(Number(vat) * 100)).toBe(Math.round(Number(gross) * 100));
    }
  });

  it("adds VAT on top of an exclusive amount", () => {
    expect(splitVat("100.00", 20, false)).toEqual({ net: "100.00", vat: "20.00", gross: "120.00" });
    expect(splitVat("0.03", 20, false)).toEqual({ net: "0.03", vat: "0.01", gross: "0.04" });
  });

  it("handles a zero VAT rate and rejects bad input", () => {
    expect(splitVat("50.00", 0, true)).toEqual({ net: "50.00", vat: "0.00", gross: "50.00" });
    expect(() => splitVat("1.234", 20, true)).toThrow();
    expect(() => splitVat("10.00", 101, true)).toThrow();
  });
});

describe("planMikroEvent", () => {
  it("turns a delivered item into a commission service invoice to the vendor", () => {
    const plan = planMikroEvent(event("order_item.delivered", delivered), config);
    expect(plan).toMatchObject({
      action: "service_invoice",
      ref: "GS-K-55",
      vendorId: 7,
      hizmetKod: "HZM-KOM",
      amounts: { net: "83.33", vat: "16.67", gross: "100.00" },
      entityType: "order_item",
      entityId: 55,
      documentKind: "mikro_commission_invoice",
    });
  });

  it("skips a zero commission and sends an incomplete payload to review", () => {
    expect(planMikroEvent(event("order_item.delivered", { ...delivered, commissionAmount: "0.00" }), config)).toEqual({ action: "skip", reason: "KOMISYON_SIFIR" });
    expect(planMikroEvent(event("order_item.delivered", { ...delivered, deliveredAt: undefined }), config)).toMatchObject({ action: "review" });
  });

  it("invoices AI usage through the adjustment and skips the duplicate ai_usage.charged event", () => {
    const adjustment = { adjustmentId: 9, vendorId: 7, kind: "ai_usage", amount: "75.00", orderItemId: null, refType: "ai_generation_job", refId: "3", reason: "AI", createdByAdminId: null, recordedAt: "2026-12-14T08:00:00.000Z", currency: "TRY" };
    expect(planMikroEvent(event("vendor_adjustment.recorded", adjustment), config)).toMatchObject({ action: "service_invoice", ref: "GS-A-9", hizmetKod: "HZM-AI", documentKind: "mikro_ai_usage_invoice" });
    expect(planMikroEvent(event("ai_usage.charged", {}), config)).toMatchObject({ action: "skip" });
    expect(planMikroEvent(event("vendor_adjustment.recorded", adjustment), { ...config, hizmet: { komisyon: "HZM-KOM" } })).toMatchObject({ action: "review", reason: "MIKRO_HIZMET_YAPAY_ZEKA_TANIMSIZ" });
  });

  it("sends a basket v2 shipping refund to the accountant instead of guessing a document", () => {
    expect(planMikroEvent(event("shipping_refund.completed", { shippingChargeId: 70, refundedAmount: "59.90" }), config))
      .toEqual({ action: "review", reason: "KARGO_IADESI_MUHASEBECI_KARARI" });
  });

  it("does not block an order with penalties by default, and invoices them when asked to", () => {
    const penalty = { adjustmentId: 4, vendorId: 7, kind: "late_shipment_penalty", amount: "25.00", orderItemId: 55, refType: null, refId: null, reason: "48 saat", createdByAdminId: null, recordedAt: "2026-12-14T08:00:00.000Z", currency: "TRY" };
    expect(planMikroEvent(event("vendor_adjustment.recorded", penalty), config)).toEqual({ action: "skip", reason: "CEZA_MIKROYA_GONDERILMIYOR" });
    expect(planMikroEvent(event("vendor_adjustment.recorded", penalty), { ...config, cezaModu: "fatura" })).toMatchObject({ action: "service_invoice", ref: "GS-C-4", hizmetKod: "HZM-CEZA" });
  });

  it("leaves product sales to the vendor by default and holds them only when configured", () => {
    for (const type of ["order.paid", "order_item.cancelled_after_payment"] as const) {
      expect(planMikroEvent(event(type, {}), config)).toEqual({ action: "skip", reason: "URUN_FATURASINI_SATICI_KESER" });
      expect(planMikroEvent(event(type, {}), { ...config, urunSatisModu: "inceleme" })).toMatchObject({ action: "review" });
    }
  });

  it("checks a refunded item for an earlier commission invoice", () => {
    expect(planMikroEvent(event("refund.completed", { orderItemId: 55 }), config)).toEqual({ action: "commission_reversal_check", ref: "GS-K-55", orderItemId: 55, skipReason: "URUN_FATURASINI_SATICI_KESER" });
    expect(planMikroEvent(event("refund.completed", {}), config)).toMatchObject({ action: "review" });
    expect(planMikroEvent(event("refund.completed", { orderItemId: 55 }), { ...config, urunSatisModu: "inceleme" })).toMatchObject({ action: "review" });
  });

  it("routes reversals, manual adjustments, orphaned payments and unknown events to a human", () => {
    expect(planMikroEvent(event("vendor_adjustment.reversed", {}), config)).toMatchObject({ action: "review" });
    expect(planMikroEvent(event("payment.orphaned", {}), config)).toMatchObject({ action: "review" });
    const manual = { adjustmentId: 2, vendorId: 7, kind: "manual", amount: "10.00", recordedAt: "2026-12-14T08:00:00.000Z" };
    expect(planMikroEvent(event("vendor_adjustment.recorded", manual), config)).toMatchObject({ action: "review", reason: "KESINTI_TURU_MANUAL_INCELEME" });
    expect(planMikroEvent(event("payout.paid", {}), config)).toMatchObject({ action: "skip" });
    expect(planMikroEvent(event("payout.paid", {}), { ...config, odemeModu: "inceleme" })).toMatchObject({ action: "review" });
  });

  it("builds short, SQL-safe references and cari codes", () => {
    expect(mikroRef("K", 123456789)).toBe("GS-K-123456789");
    expect(() => mikroRef("K", 0)).toThrow();
    expect(mikroCariSuffix("Ferhat Taşkın", 17)).toBe("F017");
    expect(mikroCariSuffix("Şule Çiçek", 4)).toBe("S004");
    expect(mikroCariSuffix("İpek Butik", 1234)).toBe("I1234");
    expect(mikroCariSuffix("  ömer tekstil", 9)).toBe("O009");
    expect(mikroCariSuffix("123 Moda", 5)).toBe("M005");
    expect(mikroCariSuffix("---", 5)).toBe("X005");
  });
});
