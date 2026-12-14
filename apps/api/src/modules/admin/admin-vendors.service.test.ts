import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog/search-index.service", () => ({ reindexVendorProducts: vi.fn(() => Promise.resolve()) }));
vi.mock("../notifications/vendor-activation-notification.service", () => ({ notifyVendorActivated: vi.fn() }));
vi.mock("../vendors/vendor.repository", () => ({ findVendorById: vi.fn(), updateVendorProfile: vi.fn() }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn(() => Promise.resolve()) }));
vi.mock("./admin-vendors.repository", () => ({
  deleteVendorIfNoBusinessHistory: vi.fn(),
  updateVendorStatus: vi.fn(),
}));

import { notifyVendorActivated } from "../notifications/vendor-activation-notification.service";
import { reindexVendorProducts } from "../catalog/search-index.service";
import { createNotification } from "../notifications/notifications.repository";
import { findVendorById, updateVendorProfile } from "../vendors/vendor.repository";
import { updateVendorStatus } from "./admin-vendors.repository";
import {
  applyVendorAction,
  InvalidVendorTaxIdError,
  updateVendorLegalIdentity,
  VendorActionNotAllowedError,
  VendorStatusChangedError,
} from "./admin-vendors.service";

const pendingVendor = {
  id: 7,
  status: "pending",
  email: "magaza@example.com",
  fullName: "Mağaza Yetkilisi",
  storeName: "Örnek Mağaza",
  taxId: "1234567890",
  phone: "5555555555",
  legalAddress: "İstanbul",
  emailVerifiedAt: new Date(),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(findVendorById).mockResolvedValue(pendingVendor as never);
  vi.mocked(updateVendorStatus).mockResolvedValue({ ...pendingVendor, status: "active" } as never);
});

describe("applyVendorAction approval", () => {
  it("claims only a pending application and sends the activation message", async () => {
    await applyVendorAction(7, "approve");

    expect(updateVendorStatus).toHaveBeenCalledWith(7, "active", "pending");
    expect(notifyVendorActivated).toHaveBeenCalledOnce();
  });

  it("does not send a duplicate message when another admin won the approval race", async () => {
    vi.mocked(updateVendorStatus).mockResolvedValue(null);

    await expect(applyVendorAction(7, "approve")).rejects.toBeInstanceOf(VendorStatusChangedError);
    expect(notifyVendorActivated).not.toHaveBeenCalled();
  });

  it("does not label a later account reactivation as a new membership approval", async () => {
    vi.mocked(findVendorById).mockResolvedValue({ ...pendingVendor, status: "suspended" } as never);

    await applyVendorAction(7, "activate");

    expect(updateVendorStatus).toHaveBeenCalledWith(7, "active", ["suspended", "banned"]);
    expect(notifyVendorActivated).not.toHaveBeenCalled();
  });
});

// bkz. mağaza denetimi VB-15.
describe("applyVendorAction status guards", () => {
  it("refuses to reactivate a self-closed or pending vendor", async () => {
    for (const status of ["closed", "pending", "active"]) {
      vi.mocked(findVendorById).mockResolvedValue({ ...pendingVendor, status } as never);
      await expect(applyVendorAction(7, "activate")).rejects.toBeInstanceOf(VendorActionNotAllowedError);
    }
    expect(updateVendorStatus).not.toHaveBeenCalled();
  });

  it("refuses to suspend or ban a self-closed vendor (closed -> suspended -> active bypass)", async () => {
    vi.mocked(findVendorById).mockResolvedValue({ ...pendingVendor, status: "closed" } as never);
    await expect(applyVendorAction(7, "suspend")).rejects.toBeInstanceOf(VendorActionNotAllowedError);
    await expect(applyVendorAction(7, "ban")).rejects.toBeInstanceOf(VendorActionNotAllowedError);
    expect(updateVendorStatus).not.toHaveBeenCalled();
  });

  it("reports a concurrent status change instead of a missing vendor", async () => {
    vi.mocked(findVendorById).mockResolvedValue({ ...pendingVendor, status: "active" } as never);
    vi.mocked(updateVendorStatus).mockResolvedValue(null);
    await expect(applyVendorAction(7, "suspend")).rejects.toBeInstanceOf(VendorStatusChangedError);
  });
});

// bkz. mağaza denetimi VB-6.
describe("updateVendorLegalIdentity", () => {
  const activeVendor = { ...pendingVendor, status: "active", vendorType: "business" };

  it("writes only the changed fields, notifies the vendor and reindexes on a store name change", async () => {
    vi.mocked(findVendorById).mockResolvedValue(activeVendor as never);
    vi.mocked(updateVendorProfile).mockResolvedValue({ ...activeVendor, storeName: "Yeni Unvan" } as never);

    const result = await updateVendorLegalIdentity(7, { storeName: "Yeni Unvan", taxId: "1234567890" });

    expect(updateVendorProfile).toHaveBeenCalledWith(7, { storeName: "Yeni Unvan" });
    expect(result.changedFields).toEqual(["storeName"]);
    expect(createNotification).toHaveBeenCalledOnce();
    expect(reindexVendorProducts).toHaveBeenCalledWith(7);
  });

  it("does nothing when no field changes", async () => {
    vi.mocked(findVendorById).mockResolvedValue(activeVendor as never);
    const result = await updateVendorLegalIdentity(7, { fullName: "Mağaza Yetkilisi" });
    expect(result.changedFields).toEqual([]);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("rejects a non-TCKN tax id for an individual seller", async () => {
    vi.mocked(findVendorById).mockResolvedValue({ ...activeVendor, vendorType: "individual" } as never);
    await expect(updateVendorLegalIdentity(7, { taxId: "9876543210" })).rejects.toBeInstanceOf(InvalidVendorTaxIdError);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });
});
