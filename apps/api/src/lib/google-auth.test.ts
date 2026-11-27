import { beforeEach, describe, expect, it, vi } from "vitest";

const google = vi.hoisted(() => ({ payload: undefined as Record<string, unknown> | undefined }));

vi.mock("../config/env", () => ({ env: { GOOGLE_CLIENT_ID: "test-client.apps.googleusercontent.com" } }));
vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    async verifyIdToken() {
      return { getPayload: () => google.payload };
    }
  },
}));

import { GoogleEmailNotVerifiedError, InvalidGoogleTokenError, verifyGoogleIdToken } from "./google-auth";

const basePayload = { sub: "google-sub-1", email: "kurban@gmail.com", name: "Kurban Kişi", picture: null };

// bkz. güvenlik denetimi H1: e-posta üzerinden hesap bağlama yalnızca
// Google'ın doğruladığı e-postalarla yapılabilir.
describe("verifyGoogleIdToken", () => {
  beforeEach(() => {
    google.payload = undefined;
  });

  it("returns the identity when Google verified the email", async () => {
    google.payload = { ...basePayload, email_verified: true };
    await expect(verifyGoogleIdToken("token")).resolves.toMatchObject({
      googleId: "google-sub-1",
      email: "kurban@gmail.com",
      emailVerified: true,
    });
  });

  it.each([false, undefined, "true", 1])("rejects a token whose email_verified is %s", async (emailVerified) => {
    google.payload = { ...basePayload, email_verified: emailVerified };
    await expect(verifyGoogleIdToken("token")).rejects.toBeInstanceOf(GoogleEmailNotVerifiedError);
  });

  it("still rejects a token without subject or email as invalid", async () => {
    google.payload = { email_verified: true, email: "kurban@gmail.com" };
    await expect(verifyGoogleIdToken("token")).rejects.toBeInstanceOf(InvalidGoogleTokenError);
  });
});
