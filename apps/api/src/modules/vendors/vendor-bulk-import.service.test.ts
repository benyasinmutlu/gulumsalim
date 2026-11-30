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

import { AI_BUDGET_FALLBACK_WARNING } from "./bulk-import-ai-budget";
import { importProductsFromCsv, setBulkAiBudgetReserverForTests } from "./vendor-bulk-import.service";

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
