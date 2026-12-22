import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

// bkz. satıcı paneli denetimi C1 (KRİTİK): varyantlı ürün varyant seçilmeden
// kanal barkoduna eşlenemez; varyant ürüne ait olmalı; hatalı eşleme varyant
// seçilerek onarılır ve onarılmadan yeniden açılamaz.

const mocks = vi.hoisted(() => ({
  insertChannelListing: vi.fn(),
  insertVariantListingsByBarcode: vi.fn(),
  assignChannelListingVariant: vi.fn(),
  getVendorChannelListing: vi.fn(),
  setListingEnabled: vi.fn(),
  listVendorChannelListings: vi.fn(),
}));

vi.mock("./inventory-sync.repository", () => mocks);
vi.mock("./credentials.repository", () => ({
  deleteVendorCredentials: vi.fn(),
  getVendorChannelStatuses: vi.fn(async () => []),
  getVendorCredentials: vi.fn(),
  markVendorCredentialError: vi.fn(),
  setVendorCredentials: vi.fn(),
}));
vi.mock("./channel-client", () => ({ getChannelClient: vi.fn() }));
vi.mock("./channel-order.service", () => ({ processChannelOrderOnce: vi.fn() }));

import integrationsRoutes from "./integrations.routes";
import errorHandlerPlugin from "../../plugins/error-handler";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(errorHandlerPlugin);
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(integrationsRoutes);
  await app.ready();
  return app;
}

beforeEach(() => vi.clearAllMocks());

describe("POST /vendor/channel-listings", () => {
  it("refuses a product-level mapping for a product with variants", async () => {
    mocks.insertChannelListing.mockResolvedValue({ status: "variant_required" });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/channel-listings", payload: { channel: "trendyol", productId: 5, externalBarcode: "TY-1" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("variant_required");
    expect(mocks.insertChannelListing).toHaveBeenCalledWith({ channel: "trendyol", productId: 5, externalBarcode: "TY-1" }, 7);
    await app.close();
  });

  it("refuses a variant that does not belong to the product", async () => {
    mocks.insertChannelListing.mockResolvedValue({ status: "variant_not_found" });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/channel-listings", payload: { channel: "trendyol", productId: 5, variantId: 999, externalBarcode: "TY-1" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain("bu ürüne ait değil");
    await app.close();
  });

  it("creates a variant mapping", async () => {
    mocks.insertChannelListing.mockResolvedValue({ status: "created", listing: { id: 1, variantId: 11 } });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/channel-listings", payload: { channel: "ikas", productId: 5, variantId: 11, externalBarcode: " SKU-11 " } });
    expect(res.statusCode).toBe(201);
    expect(mocks.insertChannelListing.mock.calls[0]![0]).toMatchObject({ variantId: 11, externalBarcode: "SKU-11" });
    await app.close();
  });
});

describe("POST /vendor/channel-listings/map-variants", () => {
  it("maps every variant by its own barcode and reports skipped ones", async () => {
    mocks.insertVariantListingsByBarcode.mockResolvedValue({
      created: [{ variantId: 11, barcode: "B-11", listingId: 1 }],
      skipped: [{ variantId: 12, label: "M / Kırmızı", reason: "Varyantın barkodu yok" }],
    });
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/channel-listings/map-variants", payload: { channel: "trendyol", productId: 5 } });
    expect(res.statusCode).toBe(201);
    expect(res.json().skipped).toHaveLength(1);
    expect(mocks.insertVariantListingsByBarcode).toHaveBeenCalledWith(7, 5, "trendyol");
    await app.close();
  });

  it("is not offered for Ticimax (needs a variation id per variant)", async () => {
    const app = await buildApp();
    const res = await app.inject({ method: "POST", url: "/vendor/channel-listings/map-variants", payload: { channel: "ticimax", productId: 5 } });
    expect(res.statusCode).toBe(400);
    expect(mocks.insertVariantListingsByBarcode).not.toHaveBeenCalled();
    await app.close();
  });
});

describe("PATCH /vendor/channel-listings/:id", () => {
  it("repairs a bad mapping by assigning the variant and then enabling it", async () => {
    mocks.assignChannelListingVariant.mockResolvedValue("ok");
    mocks.getVendorChannelListing.mockResolvedValue({ id: 3, needsVariant: false, foreignVariant: false });
    mocks.setListingEnabled.mockResolvedValue({ id: 3, enabled: true });
    const app = await buildApp();
    const res = await app.inject({ method: "PATCH", url: "/vendor/channel-listings/3", payload: { variantId: 11, enabled: true } });
    expect(res.statusCode).toBe(200);
    expect(mocks.assignChannelListingVariant).toHaveBeenCalledWith(3, 7, 11);
    expect(mocks.setListingEnabled).toHaveBeenCalledWith(3, 7, true);
    await app.close();
  });

  it("will not re-enable a mapping that still needs a variant", async () => {
    mocks.getVendorChannelListing.mockResolvedValue({ id: 3, needsVariant: true, foreignVariant: false });
    const app = await buildApp();
    const res = await app.inject({ method: "PATCH", url: "/vendor/channel-listings/3", payload: { enabled: true } });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("variant_required");
    expect(mocks.setListingEnabled).not.toHaveBeenCalled();
    await app.close();
  });

  it("still lets a seller pause any mapping", async () => {
    mocks.setListingEnabled.mockResolvedValue({ id: 3, enabled: false });
    const app = await buildApp();
    const res = await app.inject({ method: "PATCH", url: "/vendor/channel-listings/3", payload: { enabled: false } });
    expect(res.statusCode).toBe(200);
    expect(mocks.getVendorChannelListing).not.toHaveBeenCalled();
    await app.close();
  });

  it("reports a variant from another product and a taken variant", async () => {
    const app = await buildApp();
    mocks.assignChannelListingVariant.mockResolvedValueOnce("variant_not_found");
    expect((await app.inject({ method: "PATCH", url: "/vendor/channel-listings/3", payload: { variantId: 99 } })).statusCode).toBe(400);
    mocks.assignChannelListingVariant.mockResolvedValueOnce("conflict");
    expect((await app.inject({ method: "PATCH", url: "/vendor/channel-listings/3", payload: { variantId: 12 } })).statusCode).toBe(409);
    await app.close();
  });
});
