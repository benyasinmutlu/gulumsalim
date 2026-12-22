import ExcelJS from "exceljs";
import { beforeEach, expect, it, vi } from "vitest";
import { applyTrendyolStock, importProductsFromFile, importRows, parseFileToRows } from "./vendor-bulk-import.service";
import { trendyolImageUrl } from "./trendyol-import-media";

const mocks = vi.hoisted(() => ({
  download: vi.fn(),
  save: vi.fn(),
  remove: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("./marketplace-media-batches", () => ({
  withMarketplaceMediaBatch: (_vendor: number, _sources: string[], run: (keys: Map<string, string>) => unknown) => run(new Map()),
}));
vi.mock("../integrations/safe-feed-http", () => ({ downloadPublicImage: mocks.download }));
vi.mock("./image-upload.service", () => ({ saveProductImage: mocks.save }));
vi.mock("../../lib/storage", () => ({ deleteObject: mocks.remove }));
vi.mock("../catalog/category-guard", () => ({
  findSelectableCategoryIdByValue: vi.fn(async (value) => value === "dis-giyim" ? 4 : null),
}));
vi.mock("./vendor-products.repository", () => ({
  findProductBySlugAnyVendor: vi.fn(async () => null),
  findVendorProductFingerprints: vi.fn(async () => new Set<string>()),
  insertVendorProductWithVariants: mocks.insert,
}));

const first = "https://cdn.dsmcdn.com/ty111/product/front.jpg";
const second = "https://cdn.dsmcdn.com/ty111/product/back.jpg";
const third = "https://cdn.dsmcdn.com/ty111/product/blue.jpg";
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);

async function workbook(supplierStockCode: string | number = "000SKU1") {
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet("Ürünler");
  sheet.addRows([
    ["Barkod", "Model Kodu", "Ürün Rengi", "Beden", "Ürün Adı", "Kategori İsmi", "Fiyat", "Tedarikçi Stok Kodu", "Görsel 1", "Görsel 2", "Stok"],
    [1, "000M", "Bej", "S", "Kruvaze Kadın Ceket", "Ceket", 125, supplierStockCode, first, second],
    [2, "000M", "Bej", "M", "Kruvaze Kadın Ceket", "Ceket", 130, "000SKU2", first, second, 3],
    [3, "000M", "Mavi", "S", "Kruvaze Kadın Ceket", "Ceket", 140, "000SKU3", third],
  ]);
  for (let row = 2; row <= 4; row++) sheet.getCell(`A${row}`).numFmt = "0000000000000";
  return Buffer.from(await book.xlsx.writeBuffer());
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.insert.mockResolvedValue({ id: 1 });
  mocks.download.mockImplementation(async (url: URL) => ({ status: 200, body: Buffer.concat([jpeg, Buffer.from(url.pathname)]) }));
  mocks.save.mockImplementation(async (_vendor: number, body: Buffer) =>
    "/uploads/" + body.subarray(jpeg.length).toString().split("/").at(-1) + ".webp");
});

it("accepts only canonical Trendyol CDN image URLs", () => {
  expect(trendyolImageUrl(first)?.href).toBe(first);
  for (const url of [
    first.replace("https", "http"),
    first.replace("dsmcdn.com", "dsmcdn.com.example"),
    first.replace("cdn.dsmcdn.com", "127.0.0.1"),
    first.replace("cdn.dsmcdn.com", "user@cdn.dsmcdn.com"),
    first.replace("cdn.dsmcdn.com", "cdn.dsmcdn.com:444"),
    first.replace(".jpg", ".svg"),
  ]) expect(trendyolImageUrl(url)).toBeNull();
});

it("previews image slots and preserves barcode, supplier code and stock choices through the worker", async () => {
  const file = await workbook();
  const filename = "Ürünleriniz (2).xlsx";
  const preview = await importProductsFromFile(7, file, filename, true);
  expect(preview[0]).toMatchObject({
    status: "valid", modelCode: "000M", changes: { category: "dis-giyim", categoryId: 4 },
    trendyolPreview: { images: [
      { color: "Bej", slot: 1, source: first },
      { color: "Bej", slot: 2, source: second },
      { color: "Mavi", slot: 1, source: third },
    ] },
  });
  expect(mocks.download).not.toHaveBeenCalled();
  await expect(importProductsFromFile(7, file, filename)).rejects.toThrow("kuyruğuyla");

  const rows = await parseFileToRows(file, filename);
  applyTrendyolStock(rows, { mode: "bulk", quantity: 4 });
  expect(rows[0]!.trendyol!.variants.map((variant) => variant.stock)).toEqual([4, 3, 4]);
  applyTrendyolStock(rows, { mode: "draft" });
  expect(rows[0]!.trendyol!.variants.map((variant) => variant.stock)).toEqual([0, 3, 0]);
  expect(() => applyTrendyolStock(rows, { mode: "variant", quantities: { "3": 10 } })).toThrow("eşleşmiyor");
  applyTrendyolStock(rows, { mode: "variant", quantities: { "2": 8, "4": 9 } });
  const progress = vi.fn(async () => {});
  expect(await importRows(7, JSON.parse(JSON.stringify(rows)), false, progress)).toMatchObject([{ status: "created" }]);
  expect(progress).toHaveBeenCalledWith(1);
  expect(mocks.download).toHaveBeenCalledTimes(3);
  expect(mocks.insert).toHaveBeenCalledWith(7,
    expect.objectContaining({ trendyolModelCode: "000M", status: "draft" }),
    [
      expect.objectContaining({ size: "S", color: "Bej", barcode: "0000000000001", supplierStockCode: "000SKU1", stock: 8 }),
      expect.objectContaining({ size: "M", color: "Bej", barcode: "0000000000002", supplierStockCode: "000SKU2", stock: 3, priceOverride: "130.00" }),
      expect.objectContaining({ size: "S", color: "Mavi", barcode: "0000000000003", supplierStockCode: "000SKU3", stock: 9, priceOverride: "140.00" }),
    ],
    true,
    [
      { variantColor: "Bej", sortOrder: 0, url: "/uploads/front.jpg.webp" },
      { variantColor: "Bej", sortOrder: 1, url: "/uploads/back.jpg.webp" },
      { variantColor: "Mavi", sortOrder: 2, url: "/uploads/blue.jpg.webp" },
    ],
  );
});

it("reports failed slots and rolls back staged media, allowing a later retry", async () => {
  const rows = await parseFileToRows(await workbook(), "Ürünleriniz.xlsx");
  mocks.download.mockImplementationOnce(async () => ({ status: 302, body: Buffer.alloc(0) }));
  const result = await importRows(7, rows);
  expect(result).toMatchObject([{ status: "skipped", modelCode: "000M",
    imageErrors: [{ color: "Bej", slot: 1, message: "CDN, HTTP 302 döndürdü." }],
  }]);
  expect(mocks.insert).not.toHaveBeenCalled();
  expect(mocks.remove.mock.calls.flat()).toEqual(["/uploads/back.jpg.webp", "/uploads/blue.jpg.webp"]);
  await expect(importRows(7, rows)).resolves.toMatchObject([{ status: "created" }]);
});

it("reports a supplier code Excel cannot represent losslessly as a number", async () => {
  const file = await workbook(1_234_567_890_123_456);
  const preview = await importProductsFromFile(7, file, "Ürünleriniz.xlsx", true);
  expect(preview).toMatchObject([{
    row: 2, status: "skipped", reason: expect.stringContaining("tedarikçi stok kodunu Excel'de metin"),
  }]);
  expect(mocks.download).not.toHaveBeenCalled();
});

it("retries a temporary CDN failure without changing gallery order", async () => {
  const rows = await parseFileToRows(await workbook(), "Ürünleriniz.xlsx");
  mocks.download.mockImplementationOnce(async () => ({ status: 503, body: Buffer.alloc(0) }));
  await expect(importRows(7, rows)).resolves.toMatchObject([{ status: "created" }]);
  expect(mocks.download.mock.calls.filter(([url]) => url.href === first)).toHaveLength(2);
  expect(mocks.save).toHaveBeenCalledTimes(3);
  expect(mocks.insert.mock.calls[0]![4]).toEqual([
    { variantColor: "Bej", sortOrder: 0, url: "/uploads/front.jpg.webp" },
    { variantColor: "Bej", sortOrder: 1, url: "/uploads/back.jpg.webp" },
    { variantColor: "Mavi", sortOrder: 2, url: "/uploads/blue.jpg.webp" },
  ]);
});


it("matches variable columns and resolves categories outside the acceptance workbook", async () => {
  const { findSelectableCategoryIdByValue } = await import("../catalog/category-guard");
  vi.mocked(findSelectableCategoryIdByValue).mockResolvedValueOnce(12);
  const book = new ExcelJS.Workbook();
  book.addWorksheet("Export").addRows([
    ["GTIN", "Model Code", "Color", "Size", "Product Title", "Category Name", "Brand", "Price", "Image URL 1"],
    ["0075", "Shoe123", "White", "42", "Unisex Daily Sneakers", "Ayakkabılar", "Different brand", 840, first],
  ]);
  const file = Buffer.from(await book.xlsx.writeBuffer());
  const rows = await parseFileToRows(file, "arbitrary-name.xlsx");
  expect(rows[0]).toMatchObject({ brand: "Different brand", categorySlug: "Ayakkabılar", trendyol: {
    model: "Shoe123", variants: [{ barcode: "0075", color: "White", size: "42" }],
    images: [{ color: "White", slot: 1, source: first }],
  } });
  expect(await importProductsFromFile(7, file, "arbitrary-name.xlsx", true)).toMatchObject([
    { status: "valid", changes: { categoryId: 12 } },
  ]);
});
