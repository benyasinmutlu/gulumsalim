import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyGoogleIdToken: vi.fn(),
  findCustomerByGoogleId: vi.fn(),
  findCustomerByEmail: vi.fn(),
  linkGoogleId: vi.fn(),
  createGoogleCustomer: vi.fn(),
  deleteCustomerAccountData: vi.fn(),
  syncProductToIndexInBackground: vi.fn(),
}));

vi.mock("../../lib/google-auth", () => ({ verifyGoogleIdToken: mocks.verifyGoogleIdToken }));
vi.mock("./auth.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.repository")>()),
  findCustomerByGoogleId: mocks.findCustomerByGoogleId,
  findCustomerByEmail: mocks.findCustomerByEmail,
  linkGoogleId: mocks.linkGoogleId,
  createGoogleCustomer: mocks.createGoogleCustomer,
  deleteCustomerAccountData: mocks.deleteCustomerAccountData,
}));
vi.mock("../catalog/search-index.service", () => ({ syncProductToIndexInBackground: mocks.syncProductToIndexInBackground }));

import { deleteCustomerAccount, loginWithGoogle } from "./auth.service";
import { unprovenAccountResetFields } from "./auth.repository";

const identity = { googleId: "google-sub-1", email: "kurban@gmail.com", emailVerified: true, fullName: "Kurban", picture: null };

// bkz. güvenlik denetimi H1 ("pre-account takeover").
describe("loginWithGoogle account linking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verifyGoogleIdToken.mockResolvedValue(identity);
    mocks.findCustomerByGoogleId.mockResolvedValue(null);
    mocks.linkGoogleId.mockImplementation(async (id: number) => ({ id }));
  });

  it("links an existing email account with a fresh, unguessable vendor password replacement", async () => {
    mocks.findCustomerByEmail.mockResolvedValue({ id: 5, emailVerifiedAt: null, passwordHash: await bcrypt.hash("saldirgan-sifresi", 4) });
    await loginWithGoogle("token");
    expect(mocks.linkGoogleId).toHaveBeenCalledTimes(1);
    const [customerId, googleId, , replacementHash] = mocks.linkGoogleId.mock.calls[0]!;
    expect(customerId).toBe(5);
    expect(googleId).toBe("google-sub-1");
    expect(replacementHash).toMatch(/^\$2[aby]\$12\$/);
    expect(await bcrypt.compare("saldirgan-sifresi", replacementHash)).toBe(false);
  });

  it("returns the already linked account without touching it", async () => {
    mocks.findCustomerByGoogleId.mockResolvedValue({ id: 9 });
    await expect(loginWithGoogle("token")).resolves.toEqual({ id: 9 });
    expect(mocks.linkGoogleId).not.toHaveBeenCalled();
  });
});

// KVKK: silinen yorum fotoğraflarının ürünleri commit sonrası yeniden indekslenir.
describe("deleteCustomerAccount", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reindexes every product whose review photo was cleared", async () => {
    mocks.deleteCustomerAccountData.mockResolvedValue({ status: "anonymized", avatarUrl: null, reviewPhotoProductIds: [5, 9] });
    await deleteCustomerAccount(7);
    expect(mocks.syncProductToIndexInBackground).toHaveBeenCalledTimes(2);
    expect(mocks.syncProductToIndexInBackground).toHaveBeenCalledWith(5, expect.any(String));
    expect(mocks.syncProductToIndexInBackground).toHaveBeenCalledWith(9, expect.any(String));
  });

  it("does not reindex when no photo was cleared", async () => {
    mocks.deleteCustomerAccountData.mockResolvedValue({ status: "deleted", avatarUrl: null, reviewPhotoProductIds: [] });
    await deleteCustomerAccount(7);
    expect(mocks.syncProductToIndexInBackground).not.toHaveBeenCalled();
  });
});

describe("unprovenAccountResetFields", () => {
  it("clears the password, pending tokens and registration consents of a never-verified account", () => {
    expect(unprovenAccountResetFields(null)).toEqual({
      passwordHash: null,
      passwordResetTokenHash: null,
      passwordResetExpiresAt: null,
      emailVerificationTokenHash: null,
      emailVerificationExpiresAt: null,
      membershipConsentAt: null,
      marketingConsentAt: null,
      analyticsConsentAt: null,
    });
  });

  it("keeps an already verified account intact", () => {
    expect(unprovenAccountResetFields(new Date("2026-01-01T00:00:00Z"))).toEqual({});
  });
});
