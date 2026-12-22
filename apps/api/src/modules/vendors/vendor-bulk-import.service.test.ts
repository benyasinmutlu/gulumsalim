import ExcelJS from "exceljs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  enrichProduct: vi.fn(async () => ({ sources: {} })),
  aiEnabled: true,
}));

vi.mock("../catalog/category-guard", () => ({ findSelectableCategoryIdByValue: vi.fn(async () => 1) }));
vi.mock("./vendor-products.repository", () => ({
  findProductBySlugAnyVendor: vi.fn(async () => null),
  findVendorProductFingerprints: vi.fn(async () => new Set<string>()),
  insertVendorProductWithVariants: vi.fn(async () => ({ id: 1 })),
}));
vi.mock("../product-intelligence/enrichment/pipeline", () => ({
  enrichProduct: mocks.enrichProduct,
  defaultProviders: () => [
    { name: "ai", priority: 0, isEnabled: () => mocks.aiEnabled },
    { name: "rule", priority: 2, isEnabled: () => true },
  ],
}));
vi.mock("./bulk-import-ai-budget", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bulk-import-ai-budget")>()),
  bulkAiBudgetRedis: vi.fn(),
}));

import { insertVendorProductWithVariants } from "./vendor-products.repository";
import { AI_BUDGET_FALLBACK_WARNING } from "./bulk-import-ai-budget";
import { detectImportColumns, importProductsFromFile, importRows, parseFileToRows, importProductsFromCsv, setBulkAiBudgetReserverForTests } from "./vendor-bulk-import.service";

function csvOf(count: number) {
  const rows = Array.from({ length: count }, (_, index) => `Ürün Numara ${index},10.00,elbise`).join("\n");
  return `name,basePrice,categorySlug\n${rows}`;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.aiEnabled = true;
});

// Toplu yüklemede AI maliyet tavanı: kota dışı satırlar engellenmez, AI'sız tamamlanır.
describe("bulk import AI budget", () => {
  it("uses AI only for the granted rows and falls back to rule-based for the rest", async () => {
    const reserver = vi.fn(async () => 3);
    setBulkAiBudgetReserverForTests(reserver);
    const results = await importProductsFromCsv(7, csvOf(5), false, undefined, true);

    expect(reserver).toHaveBeenCalledWith(7, 5);
    const calls = mocks.enrichProduct.mock.calls as unknown as Array<[unknown, unknown, { providers?: Array<{ name: string }> }]>;
    expect(calls).toHaveLength(5);
    expect(calls.slice(0, 3).every(([, , opts]) => opts.providers === undefined)).toBe(true);
    expect(calls.slice(3).every(([, , opts]) => opts.providers?.every((p) => p.name !== "ai"))).toBe(true);
    expect(results.filter((r) => r.warnings?.includes(AI_BUDGET_FALLBACK_WARNING))).toHaveLength(2);
    setBulkAiBudgetReserverForTests(null);
  });

  it("does not reserve budget or warn when AI is not configured", async () => {
    mocks.aiEnabled = false;
    const reserver = vi.fn(async () => 50);
    setBulkAiBudgetReserverForTests(reserver);
    const results = await importProductsFromCsv(7, csvOf(3), false, undefined, true);
    expect(reserver).not.toHaveBeenCalled();
    expect(results.some((r) => r.warnings?.includes(AI_BUDGET_FALLBACK_WARNING))).toBe(false);
    setBulkAiBudgetReserverForTests(null);
  });

  it("accepts large AI batches instead of rejecting them", async () => {
    setBulkAiBudgetReserverForTests(async () => 0);
    await expect(importProductsFromCsv(7, csvOf(120), false, undefined, true)).resolves.toHaveLength(120);
    setBulkAiBudgetReserverForTests(null);
  });
});

it("imports Trendyol model rows together in preview and the queued import", async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Termin Süresi Bilgileri").addRow(["Kategori Adı"]);
  const sheet = workbook.addWorksheet("Ürünler");
  sheet.addRows([
    ["Barkod", "Model Kodu", "Ürün Rengi", "Beden", "Ürün Adı", "Kategori İsmi", "Ürün Açıklaması", "Fiyat"],
    ["001", "M-1", "Bej", "S", "Kruvaze Kadın Ceket", "Ceket", "Ürün açıklaması", 1199.99],
    ["002", "M-1", "Vizon", "S", "Kruvaze Kadın Ceket", "Ceket", "Ürün açıklaması", 1299.99],
    ["003", "M-1", "Bej", "M", "Kruvaze Kadın Ceket", "Ceket", "Ürün açıklaması", 1199.99],
  ]);
  const file = Buffer.from(await workbook.xlsx.writeBuffer());
  const filename = "Ürünleriniz (3).xlsx";
  const detected = await detectImportColumns(file, filename);
  expect(detected).toMatchObject({
    rowCount: 3,
    autoMap: { categorySlug: "Kategori İsmi", description: "Ürün Açıklaması" },
  });
  const preview = await importProductsFromFile(7, file, filename, true, detected.autoMap);
  expect(preview).toMatchObject([{ status: "valid", changes: { sizes: ["S", "M"], stock: 0 } }]);
  expect(insertVendorProductWithVariants).not.toHaveBeenCalled();

  const rows = await parseFileToRows(file, filename, detected.autoMap);
  await expect(importRows(7, JSON.parse(JSON.stringify(rows)))).resolves.toMatchObject([{ status: "created" }]);
  expect(insertVendorProductWithVariants).toHaveBeenCalledTimes(1);
  expect(insertVendorProductWithVariants).toHaveBeenCalledWith(
    7,
    expect.objectContaining({ description: "Ürün açıklaması", stock: 0, basePrice: "1199.99" }),
    [
      { size: "S", color: "Bej", stock: 0, barcode: "001", priceOverride: undefined },
      { size: "S", color: "Vizon", stock: 0, barcode: "002", priceOverride: "1299.99" },
      { size: "M", color: "Bej", stock: 0, barcode: "003", priceOverride: undefined },
    ],
    true,
  );
});
