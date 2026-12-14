import { expect, it } from "vitest";
import { collectionPage } from "./collection-page";

it("keeps collection order across pages and preserves legacy responses", () => {
  const products = Array.from({ length: 25 }, (_, index) => 25 - index);
  expect(collectionPage(products, {})).toEqual({ products });
  expect(collectionPage(products, { offset: "0" }).nextCursor).toBe("12");
  expect(collectionPage(products, { offset: "12" }).products).toEqual(products.slice(12,24));
  expect(collectionPage(products, { offset: "24" })).toEqual({ products: [1], total: 25, nextCursor: null });
  expect(() => collectionPage(products, { offset: "-1" })).toThrow();
});
