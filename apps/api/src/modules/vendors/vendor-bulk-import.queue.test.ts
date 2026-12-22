import Fastify, { type FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findVendorById: vi.fn(),
  add: vi.fn(),
  getJob: vi.fn(),
  insert: vi.fn(async () => ({ id: 1 }) as { id: number } | null),
  fingerprints: vi.fn(async () => new Set<string>()),
  aiEnabled: false,
}));

vi.mock("./vendor.repository", () => ({ findVendorById: mocks.findVendorById }));
vi.mock("../../lib/queue/queues", () => ({ getBulkImportQueue: () => ({ add: mocks.add, getJob: mocks.getJob }) }));
vi.mock("../catalog/category-guard", () => ({ findSelectableCategoryIdByValue: vi.fn(async () => 1) }));
vi.mock("./vendor-products.repository", () => ({
  findProductBySlugAnyVendor: vi.fn(async () => null),
  findVendorProductFingerprints: mocks.fingerprints,
  insertVendorProductWithVariants: mocks.insert,
}));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({
  enrichProduct: vi.fn(async () => ({ sources: {} })),
  defaultProviders: () => [
    { name: "ai", priority: 0, isEnabled: () => mocks.aiEnabled },
    { name: "rule", priority: 2, isEnabled: () => true },
  ],
}));
vi.mock("./bulk-import-ai-budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bulk-import-ai-budget")>()),
  bulkAiBudgetRedis: vi.fn(),
}));

import vendorBulkImportRoutes from "./vendor-bulk-import.routes";
import { BULK_IMPORT_VENDOR_NOT_ALLOWED, SYNC_COMMIT_ROW_LIMIT } from "./vendor-bulk-import.service";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(multipart);
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorBulkImportRoutes);
  await app.ready();
  return app;
}

function csvOf(count: number) {
  return `name,basePrice,categorySlug\n${Array.from({ length: count }, (_, index) => `Ürün Numara ${index},10.00,elbise`).join("\n")}`;
}

function multipartCsv(csv: string, filename = "urunler.csv") {
  const boundary = "----bulk-import-test";
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`,
  };
}

const JOB_ID = /^bulk-7-[a-f0-9]{64}$/;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.aiEnabled = false;
  mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "business" });
  mocks.insert.mockImplementation(async () => ({ id: 1 }));
  mocks.fingerprints.mockImplementation(async () => new Set<string>());
  mocks.add.mockImplementation(async (_name: string, _data: unknown, opts: { jobId: string }) => ({ id: opts.jobId }));
});

describe("large imports go to the queue instead of the 30 s request (I6)", () => {
  it("queues a pasted table above the sync limit and answers 202 with a pollable job id", async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(SYNC_COMMIT_ROW_LIMIT + 1) },
    });
    expect(response.statusCode).toBe(202);
    const body = response.json<{ jobId: string; total: number; queued: boolean }>();
    expect(body).toEqual({ jobId: expect.stringMatching(JOB_ID), total: SYNC_COMMIT_ROW_LIMIT + 1, queued: true });
    expect(mocks.insert).not.toHaveBeenCalled();
    const [, data, opts] = mocks.add.mock.calls[0]!;
    expect(data).toMatchObject({ vendorId: 7, enrichMissing: false });
    expect(opts).toEqual({ jobId: body.jobId, deduplication: { id: expect.stringMatching(JOB_ID) }, attempts: 1 });
    await app.close();
  });

  it("keeps small pasted commits synchronous and fast", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(3) } });
    expect(response.statusCode).toBe(201);
    expect(response.json<{ results: Array<{ status: string }> }>().results.map((row) => row.status)).toEqual(["created", "created", "created"]);
    expect(mocks.add).not.toHaveBeenCalled();
    await app.close();
  });

  it("previews large tables synchronously without queueing or writing", async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(SYNC_COMMIT_ROW_LIMIT + 50), dryRun: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json<{ results: unknown[] }>().results).toHaveLength(SYNC_COMMIT_ROW_LIMIT + 50);
    expect(mocks.add).not.toHaveBeenCalled();
    expect(mocks.insert).not.toHaveBeenCalled();
    await app.close();
  });

  it("queues a large uploaded file on the regular endpoint, but imports a small one in-request", async () => {
    const app = await buildApp();
    const large = await app.inject({ method: "POST", url: "/vendor/products/bulk-import", ...multipartCsv(csvOf(SYNC_COMMIT_ROW_LIMIT + 1)) });
    expect(large.statusCode).toBe(202);
    expect(large.json()).toMatchObject({ jobId: expect.stringMatching(JOB_ID), queued: true });

    const small = await app.inject({ method: "POST", url: "/vendor/products/bulk-import", ...multipartCsv(csvOf(2)) });
    expect(small.statusCode).toBe(201);
    expect(small.json()).toMatchObject({ dryRun: false, results: [{ status: "created" }, { status: "created" }] });
    expect(mocks.add).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("queues AI completion only when AI is really configured", async () => {
    const app = await buildApp();
    const off = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(2), enrichMissing: true } });
    expect(off.statusCode).toBe(201);
    mocks.aiEnabled = true;
    const on = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(2), enrichMissing: true } });
    expect(on.statusCode).toBe(202);
    expect(mocks.add.mock.calls[0]![1]).toMatchObject({ enrichMissing: true });
    await app.close();
  });
});

describe("job identity (I5)", () => {
  it("uses a fresh random job id per upload with a content-based dedupe id for in-flight duplicates", async () => {
    const app = await buildApp();
    const send = () => app.inject({ method: "POST", url: "/vendor/products/bulk-import/async", ...multipartCsv(csvOf(5)) });
    const first = (await send()).json<{ jobId: string }>();
    const second = (await send()).json<{ jobId: string }>();
    expect(first.jobId).not.toBe(second.jobId);
    const [firstOpts, secondOpts] = mocks.add.mock.calls.map((call) => call[2] as { deduplication: { id: string } });
    expect(firstOpts!.deduplication.id).toBe(secondOpts!.deduplication.id);

    // AI'lı ve AI'sız iş aynı tekilleştirme anahtarını paylaşmaz.
    await app.inject({ method: "POST", url: "/vendor/products/bulk-import/async?enrichMissing=1", ...multipartCsv(csvOf(5)) });
    expect((mocks.add.mock.calls[2]![2] as { deduplication: { id: string } }).deduplication.id).not.toBe(firstOpts!.deduplication.id);
    await app.close();
  });

  it("returns the existing job id when BullMQ deduplicates an in-flight upload", async () => {
    const existing = `bulk-7-${"b".repeat(64)}`;
    mocks.add.mockResolvedValueOnce({ id: existing });
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/async", ...multipartCsv(csvOf(5)) });
    expect(response.statusCode).toBe(202);
    expect(response.json()).toMatchObject({ jobId: existing });
    await app.close();
  });

  it("reports only known failure reasons for a failed job", async () => {
    const app = await buildApp();
    const jobId = `bulk-7-${"c".repeat(64)}`;
    const job = (failedReason: string) => ({
      id: jobId, data: { vendorId: 7, rows: [] }, progress: 40, returnvalue: null, failedReason, getState: async () => "failed",
    });
    mocks.getJob.mockResolvedValueOnce(job("Failed query: insert into products ... values (secret)"));
    const raw = await app.inject({ method: "GET", url: `/vendor/products/bulk-import/status/${jobId}` });
    expect(raw.json<{ failedReason: string }>().failedReason).not.toContain("Failed query");
    expect(raw.json()).toMatchObject({ state: "failed", failedReason: expect.stringContaining("tamamlanamadı") });

    mocks.getJob.mockResolvedValueOnce(job(BULK_IMPORT_VENDOR_NOT_ALLOWED));
    const known = await app.inject({ method: "GET", url: `/vendor/products/bulk-import/status/${jobId}` });
    expect(known.json()).toMatchObject({ failedReason: BULK_IMPORT_VENDOR_NOT_ALLOWED });
    await app.close();
  });
});

describe("seller-facing errors (I1)", () => {
  it("never returns raw database text when the import fails unexpectedly", async () => {
    mocks.fingerprints.mockRejectedValueOnce(new Error('Failed query: select "fingerprint" from "products" where vendor_id = $1'));
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(2) } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("Failed query");
    expect(response.json()).toEqual({ error: { message: expect.stringMatching(/işlenemedi/) } });
    await app.close();
  });

  it("returns our Turkish validation message for bad input", async () => {
    const app = await buildApp();
    const tooMany = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(5001) } });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json()).toEqual({ error: { message: expect.stringContaining("en fazla 5000 satır") } });

    const badJson = await app.inject({ method: "POST", url: "/vendor/products/bulk-import?detect=1", ...multipartCsv("{ nope", "urunler.json") });
    expect(badJson.statusCode).toBe(400);
    expect(badJson.json()).toEqual({ error: { message: "JSON dosyası okunamadı: geçerli bir JSON değil." } });
    await app.close();
  });

  it("marks a single failing row skipped in a synchronous commit without leaking SQL", async () => {
    mocks.insert
      .mockImplementationOnce(async () => ({ id: 1 }))
      .mockImplementationOnce(async () => { throw new Error("Failed query: insert into products"); });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/products/bulk-import/paste", payload: { csvText: csvOf(2) } });
    expect(response.statusCode).toBe(201);
    expect(response.body).not.toContain("Failed query");
    expect(response.json()).toMatchObject({ results: [{ status: "created" }, { status: "skipped", reason: expect.stringContaining("kaydedilemedi") }] });
    errorSpy.mockRestore();
    await app.close();
  });
});

describe("capabilities (M7)", () => {
  it("tells the panel whether AI completion is really available", async () => {
    const app = await buildApp();
    const off = await app.inject({ method: "GET", url: "/vendor/products/bulk-import/capabilities" });
    expect(off.json()).toEqual({ aiEnabled: false, aiRowsPerImport: 50, aiRowsPerDay: 200, syncRowLimit: SYNC_COMMIT_ROW_LIMIT, maxRows: 5000 });
    mocks.aiEnabled = true;
    const on = await app.inject({ method: "GET", url: "/vendor/products/bulk-import/capabilities" });
    expect(on.json()).toMatchObject({ aiEnabled: true });

    const detect = await app.inject({ method: "POST", url: "/vendor/products/bulk-import?detect=1", ...multipartCsv(csvOf(1)) });
    expect(detect.json()).toMatchObject({ aiEnabled: true, rowCount: 1 });
    await app.close();
  });

  it("keeps the endpoint business-only", async () => {
    mocks.findVendorById.mockResolvedValue({ id: 7, vendorType: "individual" });
    const app = await buildApp();
    const response = await app.inject({ method: "GET", url: "/vendor/products/bulk-import/capabilities" });
    expect(response.statusCode).toBe(403);
    await app.close();
  });
});
