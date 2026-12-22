import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVendorById: vi.fn(),
  getOwnedFeedSource: vi.fn(),
  claimOwnedFeedSource: vi.fn(),
  createFeedRun: vi.fn(),
  finishFeedRun: vi.fn(async () => undefined),
  markFeedSourceFailure: vi.fn(async () => true),
  fetchFeed: vi.fn(),
}));

vi.mock("../vendors/vendor.repository", () => ({ findVendorById: mocks.findVendorById }));
vi.mock("../catalog/category-guard", () => ({ assertSelectableCategory: vi.fn(), CategoryNotSelectableError: class extends Error {} }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn(async () => undefined) }));
vi.mock("./safe-feed-http", () => ({ fetchFeed: mocks.fetchFeed, validateFeedUrl: (url: string) => new URL(url) }));
vi.mock("../../lib/crypto-secret", () => ({ decryptSecret: () => "https://feed.example.com/katalog.xml", encryptSecret: (value: string) => value }));
vi.mock("./merchant-feed.repository", () => ({
  applyFeedItems: vi.fn(),
  claimOwnedFeedSource: mocks.claimOwnedFeedSource,
  countActiveFeedItems: vi.fn(async () => 0),
  createFeedRun: mocks.createFeedRun,
  createFeedSource: vi.fn(),
  finishFeedRun: mocks.finishFeedRun,
  getOwnedFeedSource: mocks.getOwnedFeedSource,
  listAdminFeedRuns: vi.fn(),
  listAdminFeedSources: vi.fn(),
  listFeedRuns: vi.fn(),
  listVendorFeedSources: vi.fn(),
  markFeedSourceFailure: mocks.markFeedSourceFailure,
  markFeedSourceSuccess: vi.fn(),
  setFeedSourceStatus: vi.fn(),
  updateFeedSource: vi.fn(),
  zeroAllSourceStocks: vi.fn(async () => 0),
}));

import merchantFeedRoutes from "./merchant-feed.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("requireAdmin", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(merchantFeedRoutes);
  await app.ready();
  return app;
}

const source = {
  id: 3, vendorId: 7, name: "ikas katalog", status: "active", leaseToken: "lease-1", consecutiveFailures: 0,
  encryptedUrl: "x", lastEtag: null, lastModified: null, lastContentHash: null, lastSuccessAt: null, staleAfterMinutes: 1440,
  intervalMinutes: 60, format: "xml", fieldMapping: {},
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "business" });
  mocks.getOwnedFeedSource.mockResolvedValue({ id: 3, status: "active" });
});

// bkz. satıcı paneli denetimi I6: "Şimdi kontrol et" 5.000 ürünlük feed'i HTTP
// isteğinde işliyor, nginx 30 sn'de kesince satıcı 504 görüyordu.
describe("manual feed check runs in the background", () => {
  it("claims the source, opens the run record and answers 202 before the sync finishes", async () => {
    mocks.claimOwnedFeedSource.mockResolvedValue(source);
    mocks.createFeedRun.mockResolvedValue(42);
    let releaseFetch: (value: never) => void = () => undefined;
    mocks.fetchFeed.mockImplementation(() => new Promise((_resolve, reject) => { releaseFetch = reject as never; }));
    const app = await buildApp();

    const response = await app.inject({ method: "POST", url: "/vendor/feed-sources/3/sync" });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ started: true, runId: 42 });
    expect(mocks.claimOwnedFeedSource).toHaveBeenCalledWith(7, 3);
    expect(mocks.fetchFeed).toHaveBeenCalledTimes(1);
    expect(mocks.finishFeedRun).not.toHaveBeenCalled();

    // Arka plandaki senkron aynı çalışma kaydını kapatır (ikinci kayıt açılmaz).
    releaseFetch(new Error("Feed sunucusu HTTP 500 döndürdü") as never);
    await vi.waitFor(() => expect(mocks.finishFeedRun).toHaveBeenCalledWith(42, expect.objectContaining({ status: "error" })));
    expect(mocks.createFeedRun).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("returns 409 when another sync holds the lease", async () => {
    mocks.claimOwnedFeedSource.mockResolvedValue(null);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/feed-sources/3/sync" });
    expect(response.statusCode).toBe(409);
    expect(mocks.createFeedRun).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps the ownership and paused checks", async () => {
    const app = await buildApp();
    mocks.getOwnedFeedSource.mockResolvedValueOnce(null);
    expect((await app.inject({ method: "POST", url: "/vendor/feed-sources/3/sync" })).statusCode).toBe(404);
    mocks.getOwnedFeedSource.mockResolvedValueOnce({ id: 3, status: "paused" });
    expect((await app.inject({ method: "POST", url: "/vendor/feed-sources/3/sync" })).statusCode).toBe(409);
    expect(mocks.claimOwnedFeedSource).not.toHaveBeenCalled();
    await app.close();
  });
});
