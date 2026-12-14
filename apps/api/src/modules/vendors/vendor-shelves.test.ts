import { beforeEach, describe, expect, it, vi } from "vitest";

// bkz. mağaza UI denetimi VU-15: /magazalar raflarının toplu ucu.
const mocks = vi.hoisted(() => ({
  vendorRows: [] as { id: number; storeSlug: string }[],
  multiSearch: vi.fn(),
  search: vi.fn(),
  fetchSocialProofByIds: vi.fn(),
}));

vi.mock("../../db/client", () => ({
  db: { select: () => ({ from: () => ({ where: async () => mocks.vendorRows }) }) },
}));
vi.mock("../../lib/meilisearch", () => ({
  PRODUCTS_INDEX: "products",
  meiliClient: { multiSearch: mocks.multiSearch, index: () => ({ search: mocks.search }) },
}));
vi.mock("../catalog/catalog.repository", () => ({ fetchSocialProofByIds: mocks.fetchSocialProofByIds }));

import { getVendorShelves, vendorShelvesQuerySchema } from "./vendor-shelves";
import { searchPopularProductsByVendors } from "../catalog/catalog.search";

function doc(id: number, vendorSlug: string) {
  return {
    id,
    name: `Ürün ${id}`,
    slug: `urun-${id}`,
    basePrice: 100,
    minPrice: 100,
    maxPrice: 120,
    compareAtPrice: null,
    createdAt: 0,
    vendorName: vendorSlug,
    vendorSlug,
    categorySlug: "giyim",
    primaryImageUrl: null,
    avgRating: 4.5,
    reviewCount: 2,
    isSecondHand: false,
    vendorIsIndividual: false,
    colors: [],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.vendorRows = [];
  mocks.fetchSocialProofByIds.mockResolvedValue(new Map());
});

describe("vendorShelvesQuerySchema", () => {
  it("dedupes and trims slugs and defaults the limit", () => {
    expect(vendorShelvesQuerySchema.parse({ slugs: "moda-evi, butik,moda-evi,," })).toEqual({ slugs: ["moda-evi", "butik"], limit: 8 });
  });

  it("rejects more than 12 stores, an empty list and a too large limit", () => {
    const thirteen = Array.from({ length: 13 }, (_, i) => `m${i}`).join(",");
    expect(vendorShelvesQuerySchema.safeParse({ slugs: thirteen }).success).toBe(false);
    expect(vendorShelvesQuerySchema.safeParse({ slugs: " , " }).success).toBe(false);
    expect(vendorShelvesQuerySchema.safeParse({ slugs: "a", limit: "13" }).success).toBe(false);
  });
});

describe("searchPopularProductsByVendors", () => {
  it("runs one multi-search with the same filter and sort as /products?vendor=&sort=popular", async () => {
    mocks.multiSearch.mockResolvedValue({ results: [{ hits: [doc(1, "a")] }, { hits: [] }] });
    const shelves = await searchPopularProductsByVendors([10, 20], 8);

    expect(mocks.multiSearch).toHaveBeenCalledTimes(1);
    expect(mocks.multiSearch.mock.calls[0]?.[0]).toEqual({
      queries: [
        { indexUid: "products", q: "", filter: "visible = true AND vendorId = 10", sort: ["avgRating:desc", "id:desc"], limit: 8 },
        { indexUid: "products", q: "", filter: "visible = true AND vendorId = 20", sort: ["avgRating:desc", "id:desc"], limit: 8 },
      ],
    });
    expect(mocks.search).not.toHaveBeenCalled();
    expect(shelves.get(10)?.[0]).toMatchObject({ id: 1, basePrice: "100.00", minPrice: "100.00", maxPrice: "120.00", vendorSlug: "a" });
    expect(shelves.get(20)).toEqual([]);
  });

  it("falls back to one search per store when multi-search is unavailable", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.multiSearch.mockRejectedValue(new Error("404 multi-search"));
    mocks.search.mockResolvedValueOnce({ hits: [doc(1, "a")], estimatedTotalHits: 1 }).mockRejectedValueOnce(new Error("down"));
    const shelves = await searchPopularProductsByVendors([10, 20], 4);

    expect(mocks.search).toHaveBeenCalledTimes(2);
    expect(mocks.search.mock.calls[0]?.[1]).toMatchObject({ filter: "visible = true AND vendorId = 10", sort: ["avgRating:desc", "id:desc"], limit: 4 });
    expect(shelves.get(10)?.map((item) => item.id)).toEqual([1]);
    expect(shelves.get(20)).toEqual([]);
  });

  it("does not call Meili without stores", async () => {
    expect((await searchPopularProductsByVendors([], 8)).size).toBe(0);
    expect(mocks.multiSearch).not.toHaveBeenCalled();
  });
});

describe("getVendorShelves", () => {
  it("keys shelves by active store slug and adds live social-proof counters", async () => {
    mocks.vendorRows = [{ id: 10, storeSlug: "a" }];
    mocks.multiSearch.mockResolvedValue({ results: [{ hits: [doc(1, "a"), doc(2, "a")] }] });
    mocks.fetchSocialProofByIds.mockResolvedValue(new Map([[1, { viewCount: 5, favoriteCount: 2, purchaseCount: 1 }]]));

    const shelves = await getVendorShelves(["a", "pasif-magaza"], 8);

    expect(Object.keys(shelves)).toEqual(["a"]);
    expect(mocks.fetchSocialProofByIds).toHaveBeenCalledWith([1, 2]);
    expect(shelves.a?.[0]).toMatchObject({ id: 1, viewCount: 5, favoriteCount: 2, purchaseCount: 1 });
    expect(shelves.a?.[1]).toMatchObject({ id: 2, viewCount: 0, favoriteCount: 0, purchaseCount: 0 });
  });
});
