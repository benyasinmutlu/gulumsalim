import { describe, expect, it } from "vitest";
import { customerVendorThreadLink, decideVendorMessage, vendorCustomerThreadLink } from "./customer-messaging.repository";
import { VENDOR_ADMIN_THREAD_LINK } from "./messaging.repository";

// bkz. satıcı denetimi I5/I6.
describe("decideVendorMessage", () => {
  it("allows replying to an existing thread, also while suspended", () => {
    expect(decideVendorMessage({ hasThread: true, hasPaidOrder: false }, false)).toBe("allowed");
    expect(decideVendorMessage({ hasThread: true, hasPaidOrder: false }, true)).toBe("allowed");
  });

  it("allows an active seller to open a thread with a customer who ordered from them", () => {
    expect(decideVendorMessage({ hasThread: false, hasPaidOrder: true }, false)).toBe("allowed");
  });

  it("does not let a suspended seller open a new thread", () => {
    expect(decideVendorMessage({ hasThread: false, hasPaidOrder: true }, true)).toBe("suspended_new_thread");
  });

  it("treats a customer without thread or order as not found", () => {
    expect(decideVendorMessage({ hasThread: false, hasPaidOrder: false }, false)).toBe("not_found");
    expect(decideVendorMessage({ hasThread: false, hasPaidOrder: false }, true)).toBe("not_found");
  });
});

describe("message notification links", () => {
  it("open the right tab and thread", () => {
    expect(VENDOR_ADMIN_THREAD_LINK).toBe("/satici/panel/mesajlar?tab=admin");
    expect(vendorCustomerThreadLink(12)).toBe("/satici/panel/mesajlar?tab=customers&customer=12");
    expect(customerVendorThreadLink(7)).toBe("/hesabim/mesajlarim?vendorId=7");
  });
});
