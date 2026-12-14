import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s3 = vi.hoisted(() => ({ send: vi.fn(async (_command: unknown) => ({})) }));

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    send = s3.send;
  },
  PutObjectCommand: class {
    constructor(public input: unknown) {}
  },
  DeleteObjectCommand: class {
    constructor(public input: unknown) {}
  },
}));

import { env } from "../config/env";
import { deleteObject, isOwnedStoredObject, storedObjectKey } from "./storage";

const originalEnv = { ...env };

function useS3(publicUrl?: string) {
  Object.assign(env, {
    STORAGE_DRIVER: "s3",
    S3_BUCKET: "gulum-media",
    S3_REGION: "eu-central-1",
    AWS_ACCESS_KEY_ID: "test",
    AWS_SECRET_ACCESS_KEY: "test",
    S3_PUBLIC_URL: publicUrl,
  });
}

afterEach(() => {
  Object.assign(env, originalEnv);
  s3.send.mockClear();
});

// bkz. güvenlik denetimi C1: depo anahtarı yalnızca bu sitenin kendi
// ürettiği URL biçimlerinden çıkarılabilir.
describe("storedObjectKey", () => {
  it("accepts the local /uploads/{key} shape produced by putObject", () => {
    expect(storedObjectKey("/uploads/products/12/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab.webp")).toBe(
      "products/12/0f1e2d3c-aaaa-bbbb-cccc-1234567890ab.webp",
    );
    expect(storedObjectKey("/uploads/site/promo-banners/x.webp")).toBe("site/promo-banners/x.webp");
  });

  it.each([
    "",
    "/uploads/",
    "/uploads/../etc/passwd",
    "/uploads/products/../../.env",
    "/uploads/products//12/a.webp",
    "/uploads/.env",
    "/uploads/products/12/a.webp?x=1",
    "/uploads/products/12/a.webp#x",
    "/uploads/products/%2e%2e/a.webp",
    "/uploads/products\\12\\a.webp",
    "uploads/products/12/a.webp",
    "/other/products/12/a.webp",
  ])("rejects a malformed or traversal key: %s", (url) => {
    expect(storedObjectKey(url)).toBeNull();
  });

  it("never maps a foreign https URL to a key with the local driver", () => {
    expect(storedObjectKey("https://cdn.example.com/products/12/a.webp")).toBeNull();
  });

  it("with S3 only accepts URLs under the configured public base", () => {
    useS3("https://cdn.example.com/");
    expect(storedObjectKey("https://cdn.example.com/products/12/a.webp")).toBe("products/12/a.webp");
    expect(storedObjectKey("https://cdn.example.com.evil.net/products/12/a.webp")).toBeNull();
    expect(storedObjectKey("https://evil.net/products/12/a.webp")).toBeNull();
    expect(storedObjectKey("http://cdn.example.com/products/12/a.webp")).toBeNull();
    expect(storedObjectKey("https://gulum-media.s3.eu-central-1.amazonaws.com/products/12/a.webp")).toBeNull();
    // eski local dosyalar S3'e geçtikten sonra da temizlenebilir
    expect(storedObjectKey("/uploads/products/12/a.webp")).toBe("products/12/a.webp");
  });

  it("with S3 and no public URL accepts only the bucket's own default host", () => {
    useS3(undefined);
    expect(storedObjectKey("https://gulum-media.s3.eu-central-1.amazonaws.com/products/12/a.webp")).toBe("products/12/a.webp");
    expect(storedObjectKey("https://other-bucket.s3.eu-central-1.amazonaws.com/products/12/a.webp")).toBeNull();
  });
});

describe("isOwnedStoredObject", () => {
  it("matches only whole owner prefixes", () => {
    expect(isOwnedStoredObject("/uploads/vendors/1/logo.webp", ["vendors/1/"])).toBe(true);
    expect(isOwnedStoredObject("/uploads/vendors/12/logo.webp", ["vendors/1/"])).toBe(false);
    expect(isOwnedStoredObject("/uploads/vendors/12/logo.webp", ["vendors/1"])).toBe(false);
    expect(isOwnedStoredObject("/uploads/products/1/a.webp", ["vendors/1/"])).toBe(false);
    expect(isOwnedStoredObject("https://evil.net/vendors/1/logo.webp", ["vendors/1/"])).toBe(false);
  });
});

describe("deleteObject", () => {
  let base: string;

  beforeEach(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), "gulum-storage-"));
    env.UPLOADS_DIR = path.join(base, "uploads");
    await mkdir(path.join(base, "uploads", "vendors", "1"), { recursive: true });
  });

  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  async function exists(file: string) {
    return stat(file).then(() => true, () => false);
  }

  it("removes a local object under UPLOADS_DIR", async () => {
    const file = path.join(base, "uploads", "vendors", "1", "a.webp");
    await writeFile(file, "x");
    await deleteObject("/uploads/vendors/1/a.webp");
    expect(await exists(file)).toBe(false);
  });

  it("never touches files outside UPLOADS_DIR", async () => {
    const secret = path.join(base, "secret.txt");
    await writeFile(secret, "x");
    await deleteObject("/uploads/../secret.txt");
    expect(await exists(secret)).toBe(true);
  });

  it("does not delete a foreign host's path as an S3 key", async () => {
    useS3("https://cdn.example.com");
    await deleteObject("https://evil.net/products/12/a.webp");
    expect(s3.send).not.toHaveBeenCalled();
  });

  it("deletes the exact key for an URL under the S3 public base", async () => {
    useS3("https://cdn.example.com/media");
    await deleteObject("https://cdn.example.com/media/products/12/a.webp");
    expect(s3.send).toHaveBeenCalledTimes(1);
    expect(s3.send.mock.calls[0]![0]).toMatchObject({ input: { Bucket: "gulum-media", Key: "products/12/a.webp" } });
  });
});
