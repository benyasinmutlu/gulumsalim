import { describe, expect, it } from "vitest";
import { redactClosedOrderContact } from "./vendor-orders.privacy";

const address = { fullName: "Ayşe Yılmaz", phone: "05551234567", city: "İstanbul", district: "Kadıköy", addressLine: "Örnek Sk. 1" };
const row = (vendorStatus: string) => ({ id: 1, vendorStatus, shippingAddress: address, orderNote: "Kapıya bırakın" });

// bkz. mağaza denetimi VB-11.
describe("redactClosedOrderContact", () => {
  it.each(["pending", "processing", "shipped"])("keeps address and note while the item is %s", (status) => {
    expect(redactClosedOrderContact(row(status))).toEqual(row(status));
  });

  it.each(["delivered", "cancelled", "refunded"])("drops address and note once the item is %s", (status) => {
    const redacted = redactClosedOrderContact(row(status));
    expect(redacted.shippingAddress).toBeNull();
    expect(redacted.orderNote).toBeNull();
    expect(redacted.id).toBe(1);
    expect(redacted.vendorStatus).toBe(status);
  });
});
