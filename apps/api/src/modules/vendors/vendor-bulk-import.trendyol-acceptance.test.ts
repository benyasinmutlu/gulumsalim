import multipart from "@fastify/multipart";
import { eq } from "drizzle-orm";
import ExcelJS from "exceljs";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { env } from "../../config/env";
import { db, pool } from "../../db/client";
import { categories, productImages, products, productVariants, vendors } from "../../db/schema/index";
import { getBulkImportQueue } from "../../lib/queue/queues";
import { startBulkImportWorker, stopBulkImportWorker } from "../../lib/queue/workers/bulk-import.worker";
import vendorBulkImportRoutes from "./vendor-bulk-import.routes";
import { detectImportColumns, importProductsFromFile, type BulkImportRowResult } from "./vendor-bulk-import.service";

const workbookPath = process.env.TRENDYOL_ACCEPTANCE_XLSX;
const useLiveCdn = process.env.TRENDYOL_ACCEPTANCE_REAL_CDN === "1";
const { download, sourceByBody, sourceByStoredUrl } = vi.hoisted(() => {
  if (process.env.TRENDYOL_ACCEPTANCE_XLSX) {
    process.env.DATABASE_URL = process.env.TRENDYOL_ACCEPTANCE_DATABASE_URL ?? "";
    process.env.REDIS_URL = process.env.TRENDYOL_ACCEPTANCE_REDIS_URL ?? "";
    process.env.UPLOADS_DIR = process.env.TRENDYOL_ACCEPTANCE_UPLOADS_DIR ?? "";
    process.env.STORAGE_DRIVER = "local";
  }
  return {
    download: vi.fn(),
    sourceByBody: new WeakMap<Buffer, string>(),
    sourceByStoredUrl: new Map<string, string>(),
  };
});

vi.mock("../integrations/safe-feed-http", async (original) => {
  const actual = await original<typeof import("../integrations/safe-feed-http")>();
  download.mockImplementation(actual.downloadPublicImage);
  return {
    ...actual,
    downloadPublicImage: async (url: URL) => {
      const result = await download(url);
      sourceByBody.set(result.body, url.href);
      return result;
    },
  };
});

vi.mock("./image-upload.service", async (original) => {
  const actual = await original<typeof import("./image-upload.service")>();
  return {
    ...actual,
    saveProductImage: async (vendorId: number, body: Buffer, mime: string) => {
      const url = await actual.saveProductImage(vendorId, body, mime);
      sourceByStoredUrl.set(url, sourceByBody.get(body)!);
      return url;
    },
  };
});

const expectedCategories = {
  "Alt - Üst Takım": "giyim",
  Elbise: "elbise",
  Ceket: "dis-giyim",
  Gömlek: "ust-giyim",
  Etek: "alt-giyim",
  Pantolon: "alt-giyim",
  Bluz: "ust-giyim",
  "Şort & Bermuda": "alt-giyim",
  Hırka: "ust-giyim",
  Yelek: "dis-giyim",
  Kazak: "ust-giyim",
  Parka: "dis-giyim",
  Jeans: "alt-giyim",
  Süveter: "ust-giyim",
  Mont: "dis-giyim",
};

type SourceVariant = {
  row: number;
  model: string;
  color: string;
  size: string;
  barcode: string;
  supplierStockCode: string;
  price: string;
  category: keyof typeof expectedCategories;
  images: { slot: number; source: string }[];
};

it.skipIf(!workbookPath)("reconciles every Trendyol row and ordered gallery with the source workbook and local store", async () => {
  const database = new URL(env.DATABASE_URL);
  const redis = new URL(env.REDIS_URL);
  if (database.hostname !== "127.0.0.1" || database.pathname !== "/trendyol_acceptance" ||
      redis.hostname !== "127.0.0.1" || env.STORAGE_DRIVER !== "local" || !path.isAbsolute(env.UPLOADS_DIR)) {
    throw new Error("Use an isolated local trendyol_acceptance database, Redis and absolute uploads directory.");
  }

  const file = await readFile(workbookPath!);
  const filename = path.basename(workbookPath!);
  const source = new ExcelJS.Workbook();
  await source.xlsx.readFile(workbookPath!);
  const sourceRows: SourceVariant[] = [];
  const sheet = source.getWorksheet("Ürünler")!;
  sheet.eachRow((row, rowNumber) => {
    if (rowNumber === 1 || !row.getCell("M").text) return;
    sourceRows.push({
      row: rowNumber, model: row.getCell("D").text, color: row.getCell("E").text, size: row.getCell("F").text,
      barcode: row.getCell("B").text, supplierStockCode: row.getCell("K").text,
      price: Number(row.getCell("O").text.replace(",", ".")).toFixed(2),
      category: row.getCell("J").text as SourceVariant["category"],
      images: Array.from({ length: 8 }, (_, index) => ({
        slot: index + 1, source: row.getCell(19 + index).text,
      })).filter((image) => image.source),
    });
  });

  const modelColors = new Set(sourceRows.map(({ model, color }) => JSON.stringify([model, color])));
  expect(sourceRows).toHaveLength(511);
  expect(modelColors.size).toBe(213);
  expect(new Set(sourceRows.map((row) => row.model)).size).toBe(121);
  expect(new Set(sourceRows.map((row) => row.category))).toEqual(new Set(Object.keys(expectedCategories)));
  const sourceImages = new Set(sourceRows.flatMap((row) => row.images.map((image) => image.source)));
  expect(sourceImages.size).toBe(1573);
  if (!useLiveCdn) {
    const jpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#729bad" } }).jpeg().toBuffer();
    download.mockImplementation(async () => ({ status: 200, body: Buffer.from(jpeg) }));
  }

  const suffix = randomUUID();
  const [vendor] = await db.insert(vendors).values({
    storeName: "Trendyol Workbook Acceptance", storeSlug: "test-" + suffix, email: suffix + "@example.invalid",
    passwordHash: "fixture", fullName: "Test Fixture", vendorType: "business",
  }).returning({ id: vendors.id });
  const queue = getBulkImportQueue();
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", async (request) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: vendor!.id };
  });
  await app.register(multipart);
  await app.register(vendorBulkImportRoutes);
  await app.ready();

  try {
    const detected = await detectImportColumns(file, filename);
    const preview = await importProductsFromFile(vendor!.id, file, filename, true, detected.autoMap);
    expect(preview).toHaveLength(121);
    const previews = new Map(preview.map((row) => [row.modelCode, row]));
    for (const row of sourceRows) {
      const entry = previews.get(row.model);
      expect(entry?.status, `model ${row.model}`).toBe("valid");
      expect(entry?.trendyolPreview?.variants.find((variant) => variant.sourceRow === row.row)).toMatchObject({
        barcode: row.barcode, supplierStockCode: row.supplierStockCode, size: row.size, color: row.color,
        priceOverride: row.price, stock: 0, stockMissing: true,
      });
      expect(entry?.trendyolPreview?.images.filter((image) => image.color === row.color)).toEqual(
        row.images.map((image) => ({ ...image, color: row.color })),
      );
    }

    // Send a multipart request with the same field order as the browser.
    async function submit() {
      const boundary = "trendyolAcceptance";
      const payload = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="stockOptions"\r\n\r\n{"mode":"draft"}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="products.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`),
        file,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const response = await app.inject({
        method: "POST", url: "/vendor/products/bulk-import/async",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, payload,
      });
      expect(response.statusCode, response.body).toBe(202);
      return response.json<{ jobId: string }>().jobId;
    }
    async function complete(jobId: string) {
      for (let attempt = 0; attempt < (useLiveCdn ? 2400 : 900); attempt++) {
        const response = await app.inject({ method: "GET", url: `/vendor/products/bulk-import/status/${jobId}` });
        expect(response.statusCode).toBe(200);
        const value = response.json<{ state: string; progress: number; result?: { results: BulkImportRowResult[] } }>();
        if (value.state === "completed") {
          expect(value.progress).toBe(100);
          return value.result!.results;
        }
        expect(value.state).not.toBe("failed");
        await new Promise((resolve) => setTimeout(resolve, useLiveCdn ? 1000 : 100));
      }
      throw new Error("Timed out waiting for isolated queue");
    }

    const jobId = await submit();
    expect(await submit()).toBe(jobId);
    startBulkImportWorker();
    const results = await complete(jobId);
    const failures = results.filter((row) => row.status !== "created");
    if (failures.length) {
      const report = failures.map(({ modelCode, reason, imageErrors }) => ({ modelCode, reason, imageErrors }));
      throw new Error(`Isolated import failures: ${JSON.stringify(report)}`);
    }
    expect(results).toHaveLength(121);
    expect(new Set(download.mock.calls.map(([url]) => url.href))).toEqual(sourceImages);

    const savedProducts = await db.select({ product: products, category: categories.slug }).from(products)
      .innerJoin(categories, eq(categories.id, products.categoryId)).where(eq(products.vendorId, vendor!.id));
    const savedVariants = await db.select({ variant: productVariants, model: products.trendyolModelCode, base: products.basePrice })
      .from(productVariants).innerJoin(products, eq(products.id, productVariants.productId)).where(eq(products.vendorId, vendor!.id));
    const savedImages = await db.select({ image: productImages, model: products.trendyolModelCode })
      .from(productImages).innerJoin(products, eq(products.id, productImages.productId))
      .where(eq(products.vendorId, vendor!.id)).orderBy(productImages.sortOrder);
    expect(savedProducts).toHaveLength(121);
    expect(savedVariants).toHaveLength(511);
    expect(savedImages).toHaveLength(1573);
    expect(new Set(savedVariants.map(({ model, variant }) => JSON.stringify([model, variant.color])))).toEqual(modelColors);

    for (const row of sourceRows) {
      const record = savedProducts.find(({ product }) => product.trendyolModelCode === row.model);
      expect(record?.product.status).toBe("draft");
      expect(record?.category).toBe(expectedCategories[row.category]);
      const saved = savedVariants.find(({ model, variant }) => model === row.model && variant.barcode === row.barcode);
      expect(saved?.variant).toMatchObject({ supplierStockCode: row.supplierStockCode, color: row.color, size: row.size, stock: 0 });
      expect(saved?.variant.priceOverride ?? saved?.base).toBe(row.price);
      const gallery = savedImages.filter(({ image, model }) => model === row.model && image.variantColor === row.color);
      expect(gallery.map(({ image }) => sourceByStoredUrl.get(image.url))).toEqual(
        row.images.map((image) => image.source),
      );
    }
    // Each ordered gallery is proven at input and persisted with the same order and color.
    for (const { image } of savedImages) {
      expect(image.url).toMatch(new RegExp(`^/uploads/products/${vendor!.id}/[a-f0-9-]+\\.webp$`));
      const bytes = await readFile(path.join(env.UPLOADS_DIR, image.url.slice("/uploads/".length)));
      expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    }

    const rerun = await submit();
    expect(rerun).not.toBe(jobId);
    expect((await complete(rerun)).every((row) => row.status === "skipped" && row.reason?.includes("kopya"))).toBe(true);
    expect(await db.select({ id: products.id }).from(products).where(eq(products.vendorId, vendor!.id))).toHaveLength(121);
  } finally {
    await stopBulkImportWorker();
    await queue.disconnect();
    await app.close();
    await pool.end();
  }
}, useLiveCdn ? 2_450_000 : 100_000);
