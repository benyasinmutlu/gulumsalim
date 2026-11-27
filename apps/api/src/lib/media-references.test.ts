import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";
import {
  buildMediaReferenceQuery,
  productMediaPrefixes,
  selectDeletableMediaUrls,
  socialPostImagePrefixes,
  vendorMediaPrefixes,
} from "./media-references";

const dialect = new PgDialect();

function fakeExecutor(referenced: string[]) {
  const execute = vi.fn(async (_query: unknown) => ({ rows: referenced.map((url) => ({ url })) }));
  return { executor: { execute } as unknown as Parameters<typeof selectDeletableMediaUrls>[0], execute };
}

// bkz. güvenlik denetimi C1: satıcı silinince depodan yalnızca o satıcıya
// ait ve başka hiçbir satırın kullanmadığı dosyalar silinmeli.
describe("buildMediaReferenceQuery", () => {
  it("checks every media column and passes URLs only as bound parameters", () => {
    const urls = ["/uploads/vendors/7/a.webp", "/uploads/vendors/7/b'); drop table products;--.webp"];
    const query = dialect.sqlToQuery(buildMediaReferenceQuery(urls));
    for (const column of [
      '"product_images"."url"',
      '"products"."video_url"',
      '"categories"."image"',
      '"collections"."cover_image"',
      '"sliders"."image"',
      '"promo_banners"."image"',
      '"promo_banner_images"."image"',
      '"customers"."avatar_url"',
      '"vendors"."logo"',
      '"vendors"."cover_image"',
      '"vendor_store_slides"."image"',
      '"vendor_social_posts"."image"',
      '"pages"."content"',
      '"settings"."value"',
      '"homepage_sections"."config"',
      '"order_refunds"."photos"',
    ]) {
      expect(query.sql).toContain(column);
    }
    expect(query.params).toEqual(urls);
    expect(query.sql).not.toContain("drop table");
  });
});

describe("selectDeletableMediaUrls", () => {
  it("keeps only this owner's stored objects that no other row references", async () => {
    const { executor, execute } = fakeExecutor(["/uploads/vendors/7/shared.webp"]);
    const result = await selectDeletableMediaUrls(
      executor,
      [
        "/uploads/vendors/7/logo.webp",
        "/uploads/vendors/7/logo.webp",
        "/uploads/vendors/7/shared.webp",
        "/uploads/products/12/victim.webp",
        "/uploads/vendors/70/other.webp",
        "https://evil.example/vendors/7/logo.webp",
        null,
        undefined,
        "",
      ],
      vendorMediaPrefixes(7),
    );
    expect(result).toEqual(["/uploads/vendors/7/logo.webp"]);
    expect(execute).toHaveBeenCalledTimes(1);
    const query = dialect.sqlToQuery(execute.mock.calls[0]![0] as never);
    expect(query.params).toEqual(["/uploads/vendors/7/logo.webp", "/uploads/vendors/7/shared.webp"]);
  });

  it("does not query the database when nothing is owned", async () => {
    const { executor, execute } = fakeExecutor([]);
    expect(await selectDeletableMediaUrls(executor, ["/uploads/products/12/victim.webp"], productMediaPrefixes(7))).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it("scopes product media to the product's own vendor", async () => {
    const { executor } = fakeExecutor([]);
    expect(
      await selectDeletableMediaUrls(
        executor,
        ["/uploads/products/7/a.webp", "/uploads/videos/7/a.mp4", "/uploads/products/8/a.webp", "https://cdn.trendyol.com/x.jpg"],
        productMediaPrefixes(7),
      ),
    ).toEqual(["/uploads/products/7/a.webp", "/uploads/videos/7/a.mp4"]);
  });

  it("limits social post covers to the vendor's own social upload folder", () => {
    expect(socialPostImagePrefixes(7)).toEqual(["vendors/7/social/"]);
  });
});
