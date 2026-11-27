import bcrypt from "bcryptjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./vendor.repository", () => ({
  consumeVendorResetToken: vi.fn(),
  closeVendorAccount: vi.fn(),
  countOpenOrderItemsForVendor: vi.fn(),
  createIndividualVendor: vi.fn(),
  createVendor: vi.fn(),
  deleteVendor: vi.fn(),
  findVendorByCustomerId: vi.fn(),
  findVendorByEmail: vi.fn(),
  findVendorById: vi.fn(),
  findVendorBySlug: vi.fn(),
  findVendorByValidEmailVerificationToken: vi.fn(),
  markVendorEmailVerified: vi.fn(),
  setVendorEmailVerificationToken: vi.fn(),
  setVendorResetToken: vi.fn(),
  updateVendorProfile: vi.fn(),
}));
vi.mock("../auth/auth.repository", () => ({ findCustomerById: vi.fn() }));
vi.mock("../admin/admin-vendors.repository", () => ({ deleteVendorIfNoBusinessHistory: vi.fn() }));
vi.mock("../homepage-sections/homepage-sections.repository", () => ({ isSeoSlugTaken: vi.fn() }));
vi.mock("../notifications/vendor-activation-notification.service", () => ({ notifyVendorActivated: vi.fn() }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn(() => Promise.resolve()) }));
vi.mock("../../lib/storage", () => ({ deleteObject: vi.fn() }));
vi.mock("../../lib/mailer", () => ({
  emailButton: vi.fn(() => ""),
  emailHeading: vi.fn(() => ""),
  emailMuted: vi.fn(() => ""),
  escapeHtml: (value: string) => value,
  renderEmailLayout: vi.fn(() => ""),
  sendMail: vi.fn(() => Promise.resolve()),
}));

import { findCustomerById } from "../auth/auth.repository";
import { findVendorById, updateVendorProfile } from "./vendor.repository";
import { updateVendorAccount, WrongCurrentPasswordError } from "./vendor-auth.service";

let customerHash = "";
let vendorHash = "";

const bankChange = {
  bankIban: "TR330006100519786457841326",
  bankAccountHolder: "Ayşe Yılmaz",
  bankOwnershipConfirmed: true,
};

function vendor(overrides: Record<string, unknown>) {
  return {
    id: 5,
    vendorType: "individual",
    customerId: 9,
    fullName: "Ayşe Yılmaz",
    email: "ayse+ind9@example.com",
    passwordHash: vendorHash,
    bankIban: null,
    bankAccountHolder: null,
    bankName: null,
    ...overrides,
  };
}

beforeAll(async () => {
  customerHash = await bcrypt.hash("musteri-sifre", 4);
  vendorHash = await bcrypt.hash("eski-kopya-sifre", 4);
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(updateVendorProfile).mockImplementation(async (_id, data) => ({ ...vendor({}), ...data }) as never);
  vi.mocked(findCustomerById).mockResolvedValue({ id: 9, passwordHash: customerHash, deletedAt: null } as never);
});

// bkz. mağaza denetimi VU-4.
describe("updateVendorAccount bank change re-auth", () => {
  it("accepts the linked customer's current password for an individual seller", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "musteri-sifre" })).resolves.toBeTruthy();
    expect(updateVendorProfile).toHaveBeenCalledOnce();
  });

  it("still accepts the vendor password as a fallback", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "eski-kopya-sifre" })).resolves.toBeTruthy();
  });

  it("rejects a wrong password", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({}) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "yanlis" })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(updateVendorProfile).not.toHaveBeenCalled();
  });

  it("does not consult a customer account for corporate vendors", async () => {
    vi.mocked(findVendorById).mockResolvedValue(vendor({ vendorType: "business", customerId: 9 }) as never);
    await expect(updateVendorAccount(5, { ...bankChange, currentPassword: "musteri-sifre" })).rejects.toBeInstanceOf(WrongCurrentPasswordError);
    expect(findCustomerById).not.toHaveBeenCalled();
  });
});
