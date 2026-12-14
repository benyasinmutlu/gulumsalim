import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../catalog/catalog.repository", () => ({
  findCategoryById: vi.fn(),
  findProductsByIds: vi.fn(async () => []),
  getCategoryIdWithDescendants: vi.fn(async (id: number) => [id, 21, 22]),
  listActiveProducts: vi.fn(async () => [{ id: 1 }]),
}));
vi.mock("../analytics/events.repository", () => ({ findProductCategoryVendor: vi.fn() }));
vi.mock("../discovery/discovery.service", () => ({ getDiscoverFeed: vi.fn() }));
vi.mock("../../lib/view-history", () => ({ getRecentlyViewedProductIds: vi.fn() }));
vi.mock("../content/content.repository", () => ({ listActivePromoBanners: vi.fn(async () => []) }));
vi.mock("./homepage-sections.repository", () => ({
  computeBestSellingProductIds: vi.fn(),
  findActiveSectionBySlug: vi.fn(),
  findNewArrivalProductIds: vi.fn(),
  listActiveSections: vi.fn(),
  listSectionBanners: vi.fn(async () => []),
}));

import { getCategoryIdWithDescendants, listActiveProducts } from "../catalog/catalog.repository";
import { previewSectionConfig } from "./homepage-sections.service";

beforeEach(() => {
  vi.clearAllMocks();
});

// bkz. listeleme denetimi PL-25.
describe("homepage category section", () => {
  it("lists products from the chosen category and its child categories", async () => {
    await previewSectionConfig({} as never, undefined, "category", { categoryId: 20, saleOnly: true });
    expect(getCategoryIdWithDescendants).toHaveBeenCalledWith(20);
    expect(listActiveProducts).toHaveBeenCalledWith(expect.objectContaining({ categoryIds: [20, 21, 22], saleOnly: true }));
  });

  it("does not query without a category", async () => {
    await previewSectionConfig({} as never, undefined, "category", {});
    expect(listActiveProducts).not.toHaveBeenCalled();
  });
});
