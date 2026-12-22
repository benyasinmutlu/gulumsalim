import { describe, expect, it } from "vitest";
import { toKurus } from "../accounting/accounting-money";
import { allocateCouponDiscount } from "./checkout-totals";
import { BasketTotalMismatchError, buildPaymentBasketV2, NonPositiveBasketItemError, shippingBasketItemRef } from "./payment-basket";

const sum = (prices: string[]) => prices.reduce((total, price) => total + (toKurus(price) ?? 0n), 0n);

describe("buildPaymentBasketV2", () => {
  // Canlı sipariş 44'ün v2 karşılığı: 200 TL kalem + 59.90 TL kargo.
  it("sends the item at its net amount plus a VIRTUAL shipping item, price = paidPrice = total", () => {
    const basket = buildPaymentBasketV2({
      total: "259.90",
      items: [{ paymentItemRef: "uuid-1", name: "İpek Şal", total: "200.00", campaignDiscount: "0.00", platformDiscount: "0.00" }],
      shipping: [{ paymentItemRef: shippingBasketItemRef("GS44", 7), vendorId: 7, storeName: "Mağaza", amount: "59.90" }],
    });
    expect(basket.price).toBe("259.90");
    expect(basket.paidPrice).toBe("259.90");
    expect(basket.basketItems).toEqual([
      { id: "uuid-1", name: "İpek Şal", category1: "Giyim", itemType: "PHYSICAL", price: "200.00" },
      { id: "kargo-GS44-7", name: "Kargo Ücreti - Mağaza", category1: "Kargo", itemType: "VIRTUAL", price: "59.90" },
    ]);
    expect(sum(basket.basketItems.map((item) => item.price))).toBe(toKurus(basket.price));
  });

  it("nets out vendor campaign and platform (coupon) shares and adds one shipping item per vendor", () => {
    const lines = ["33.33", "66.67", "100.00"];
    const coupon = allocateCouponDiscount(lines, 20.01);
    const basket = buildPaymentBasketV2({
      total: "299.79", // 200 - 20.01 (kupon) + 2 x 59.90
      items: lines.map((total, index) => ({
        paymentItemRef: `uuid-${index}`,
        name: `Ürün ${index}`,
        total,
        campaignDiscount: "0.00",
        platformDiscount: coupon[index]!.toFixed(2),
      })),
      shipping: [
        { paymentItemRef: "kargo-GS1-3", vendorId: 3, amount: "59.90" },
        { paymentItemRef: "kargo-GS1-4", vendorId: 4, amount: "59.90" },
      ],
    });
    expect(basket.basketItems.filter((item) => item.category1 === "Kargo")).toHaveLength(2);
    expect(sum(basket.basketItems.map((item) => item.price))).toBe(toKurus("299.79"));
    // Kupon payları 3.33 / 6.67 / 10.01 (en büyük kalan): toplam 20.01.
    expect(basket.basketItems.slice(0, 3).map((item) => item.price)).toEqual(["30.00", "60.00", "89.99"]);
    expect(basket.price).toBe(basket.paidPrice);

    const withVendorCampaign = buildPaymentBasketV2({
      total: "90.00",
      items: [{ paymentItemRef: "a", name: "A", total: "100.00", campaignDiscount: "10.00", platformDiscount: "0.00" }],
      shipping: [],
    });
    expect(withVendorCampaign.basketItems[0]!.price).toBe("90.00");
  });

  it("rejects an item a discount would drop to 0 TL (iyzico refuses non-positive items)", () => {
    expect(() => buildPaymentBasketV2({
      total: "59.90",
      items: [{ paymentItemRef: "a", name: "Hediye", total: "100.00", campaignDiscount: "0.00", platformDiscount: "100.00" }],
      shipping: [{ paymentItemRef: "kargo-GS1-3", vendorId: 3, amount: "59.90" }],
    })).toThrow(NonPositiveBasketItemError);
  });

  it("refuses a basket whose items do not add up to the order total", () => {
    expect(() => buildPaymentBasketV2({
      total: "259.91",
      items: [{ paymentItemRef: "a", name: "A", total: "200.00", campaignDiscount: "0.00", platformDiscount: "0.00" }],
      shipping: [{ paymentItemRef: "kargo-GS1-3", vendorId: 3, amount: "59.90" }],
    })).toThrow(BasketTotalMismatchError);
  });
});

describe("allocateCouponDiscount (platform share per line)", () => {
  it("splits the coupon in whole kuruş so the shares add up exactly", () => {
    const shares = allocateCouponDiscount(["33.33", "33.33", "33.34"], 10);
    expect(shares).toEqual([3.33, 3.33, 3.34]);
    expect(sum(shares.map((share) => share.toFixed(2)))).toBe(1000n);
    const odd = allocateCouponDiscount(["0.05", "0.05", "0.05"], 0.01);
    expect(sum(odd.map((share) => share.toFixed(2)))).toBe(1n);
  });

  it("never exceeds a line and returns zeros without a discount", () => {
    expect(allocateCouponDiscount(["10.00", "90.00"], 100)).toEqual([10, 90]);
    expect(allocateCouponDiscount(["10.00", "90.00"], 0)).toEqual([0, 0]);
  });
});
