import bcrypt from "bcryptjs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verifyGoogleIdToken: vi.fn(),
  findCustomerByGoogleId: vi.fn(),
  findCustomerByEmail: vi.fn(),
  linkGoogleId: vi.fn(),
  createGoogleCustomer: vi.fn(),
}));

vi.mock("../../lib/google-auth", () => ({ verifyGoogleIdToken: mocks.verifyGoogleIdToken }));
vi.mock("./auth.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth.repository")>()),
  findCustomerByGoogleId: mocks.findCustomerByGoogleId,
  findCustomerByEmail: mocks.findCustomerByEmail,
  linkGoogleId: mocks.linkGoogleId,
  createGoogleCustomer: mocks.createGoogleCustomer,
}));

import { loginWithGoogle } from "./auth.service";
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
