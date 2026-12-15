import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findProductsByIds: vi.fn(),
  getProducts: vi.fn(),
  computeBestSellingProductIds: vi.fn(),
  findActiveSectionById: vi.fn(),
}));

vi.mock("../catalog/catalog.repository", () => ({
  findCategoryById: vi.fn(),
  findProductsByIds: mocks.findProductsByIds,
  getCategoryIdWithDescendants: vi.fn(),
  listActiveProducts: vi.fn(async () => []),
}));
vi.mock("../catalog/catalog.service", () => ({ getProducts: mocks.getProducts }));
vi.mock("../analytics/events.repository", () => ({ findProductCategoryVendor: vi.fn() }));
vi.mock("../discovery/discovery.service", () => ({ getDiscoverFeed: vi.fn() }));
vi.mock("../../lib/view-history", () => ({ getRecentlyViewedProductIds: vi.fn() }));
vi.mock("../content/content.repository", () => ({ findPublicHomepageCollection: vi.fn(), listActivePromoBanners: vi.fn(async () => []) }));
vi.mock("./homepage-sections.repository", () => ({
  computeBestSellingProductIds: mocks.computeBestSellingProductIds,
  findActiveSectionById: mocks.findActiveSectionById,
  findActiveSectionBySlug: vi.fn(),
  findNewArrivalProductIds: vi.fn(),
  listActiveSections: vi.fn(),
  listSectionBanners: vi.fn(async () => []),
}));

import { resolveSectionListing, SECTION_LISTING_MAX_PAGE } from "./homepage-sections.service";

const product = (id: number) => ({ id, basePrice: "10.00", compareAtPrice: null, createdAt: new Date(0).toISOString() });
const range = (count: number) => Array.from({ length: count }, (_, index) => product(index + 1));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findProductsByIds.mockImplementation(async (ids: number[]) => ids.map(product));
  mocks.getProducts.mockImplementation(async ({ limit }: { limit: number }) => ({ items: range(limit) }));
});

// Anonim derin sayfa isteği tek seferde tüm kataloğu okutmamalı.
describe("resolveSectionListing caps", () => {
  it("refuses pages beyond the cap without touching the database", async () => {
    expect(await resolveSectionListing({} as never, 1, SECTION_LISTING_MAX_PAGE + 1)).toBeNull();
    expect(mocks.findActiveSectionById).not.toHaveBeenCalled();
  });

  it("clamps the row count of a curated new-arrivals listing at the deepest page", async () => {
    mocks.findActiveSectionById.mockResolvedValue({
      id: 1, title: "Yeni", algoType: "new_arrivals", sortOrder: 0, seoSlug: null,
      config: { excludedProductIds: Array.from({ length: 5_000 }, (_, index) => 1_000_000 + index) },
    });
    await resolveSectionListing({} as never, 1, SECTION_LISTING_MAX_PAGE);
    const { limit } = mocks.getProducts.mock.calls[0]![0] as { limit: number };
    expect(limit).toBeLessThanOrEqual(SECTION_LISTING_MAX_PAGE * 24 + 1);
  });

  it("keeps page 1 of a curated new-arrivals listing unchanged", async () => {
    mocks.findActiveSectionById.mockResolvedValue({
      id: 1, title: "Yeni", algoType: "new_arrivals", sortOrder: 0, seoSlug: null,
      config: { excludedProductIds: [999] },
    });
    const result = await resolveSectionListing({} as never, 1, 1);
    expect(mocks.getProducts).toHaveBeenCalledWith(expect.objectContaining({ limit: 24 + 1 + 1 }));
    expect(result?.products.map((p) => p.id)).toEqual(range(24).map((p) => p.id));
    expect(result?.hasNext).toBe(true);
  });

  it("passes only a page-sized window to ranked sections", async () => {
    mocks.findActiveSectionById.mockResolvedValue({ id: 2, title: "Çok satan", algoType: "best_sellers", sortOrder: 0, seoSlug: null, config: {} });
    mocks.computeBestSellingProductIds.mockResolvedValue(range(25).map((p) => p.id));
    const result = await resolveSectionListing({} as never, 2, SECTION_LISTING_MAX_PAGE);
    expect(mocks.computeBestSellingProductIds).toHaveBeenCalledWith(25, undefined, (SECTION_LISTING_MAX_PAGE - 1) * 24);
    expect(result?.hasNext).toBe(false);
  });

  it("does not read more than the ceiling for a curated (manual) section", async () => {
    mocks.findActiveSectionById.mockResolvedValue({
      id: 3, title: "Seçki", algoType: "featured", sortOrder: 0, seoSlug: null,
      config: { productIds: range(5_000).map((p) => p.id) },
    });
    const result = await resolveSectionListing({} as never, 3, SECTION_LISTING_MAX_PAGE);
    expect(result?.products.length).toBeLessThanOrEqual(24);
    expect(result?.hasNext).toBe(false);
  });
});
