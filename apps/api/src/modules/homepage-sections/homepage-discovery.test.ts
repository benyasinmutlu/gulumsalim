import { expect, it } from "vitest";
import { discoverySchema, resolveDiscovery } from "./homepage-discovery";

const categories = ["giyim", "elbise", "aksesuar", "cantalar", "ayakkabilar"].map((slug, index) => ({
  id: index + 1, name: slug, slug, parentId: slug === "elbise" ? 1 : null, image: null,
}));
const campaigns = [{ id: 8, title: "Kampanya", href: "/kampanyalar#kampanya-8" }];
const options = { stores: [], categories, campaigns, collections: [] };

it("only shows published cards with an active campaign target within their own dates", () => {
  const image = "/category-images/category-elbiseler.jpg";
  const common = { desktop: image, mobile: image, active: true, target: { kind: "campaign", value: 8 } };
  const config = discoverySchema.parse({
    cards: [
      { ...common, title: "Taslak", active: false },
      { ...common, title: "Yayında" },
      { ...common, title: "Geçmiş", endsAt: "2026-12-01T00:00:00Z" },
      { ...common, title: "Planlı", startsAt: "2026-12-15T00:00:00Z" },
      { ...common, title: "Geçersiz kampanya", target: { kind: "campaign", value: 9 } },
      { ...common, title: "Önceki seçki", target: { kind: "list", value: "sale" } },
    ],
    shortcuts: [],
  });
  const now = Date.parse("2026-12-14");
  expect(resolveDiscovery(config, options, now).cards.map(({ title, href }) => [title, href]))
    .toEqual([["Yayında", "/kampanyalar#kampanya-8"]]);
  expect(resolveDiscovery(config, { ...options, campaigns: [] }, now).cards).toEqual([]);
  expect(config.cards).toHaveLength(6);
});

it("keeps configured covers and order, adds the old menu categories and Elbise once, and skips inactive categories", () => {
  const image = "/uploads/new-cover.webp";
  const config = discoverySchema.parse({ cards: [], shortcuts: [{ categoryId: 4, image }, { categoryId: 999, image }] });
  const { shortcuts } = resolveDiscovery(config, options);
  expect(shortcuts.map(({ slug }) => slug)).toEqual(["cantalar", "elbise", "giyim", "aksesuar", "ayakkabilar"]);
  expect(shortcuts[0]?.image).toBe(image);
  expect(new Set(shortcuts.map((shortcut) => shortcut.image)).size).toBe(5);
  expect(resolveDiscovery(null, options).shortcuts).toHaveLength(5);
});

it("hides scheduled stores and expired discounts and rejects invalid cover paths", () => {
  const schedule = { active: true, startsAt: "2027-01-01T00:00:00Z" };
  const config = discoverySchema.parse({
    cards: [], shortcuts: [],
    stores: { ...schedule, manual: true, ids: [2] },
    tiers: [{ active: true, percent: 40, image: "/category-images/tier-40.webp", endsAt: "2026-01-01T00:00:00Z" }],
  });
  const result = resolveDiscovery(config, options, Date.parse("2026-12-14"));
  expect(result.stores?.active).toBe(false);
  expect(result.tiers).toEqual([]);
  expect(discoverySchema.safeParse({ ...config, tiers: [{ ...config.tiers?.[0], image: "/uploads/../private" }] }).success).toBe(false);
});

it("publishes independent editorial targets without reviving legacy cards or allowing redirects", () => {
  const card = { title:"Sezon", desktop:"/category-images/a.webp", mobile:"/category-images/b.webp", editorial:true, active:true };
  const parse = (target:unknown) => discoverySchema.parse({shortcuts:[],cards:[{...card,target}]});
  const resolve = (target:unknown) => resolveDiscovery(parse(target),options).cards[0]?.href;
  expect(resolve({kind:"category",value:2})).toBe("/elbise");
  expect(resolve({kind:"category",value:999})).toBeUndefined();
  expect(resolve({kind:"link",value:"/urunler?size=M"})).toBe("/urunler?size=M");
  for (const value of ["//external.test","/api/orders","/\\external.test","https://external.test"]) {
    expect(()=>parse({kind:"link",value})).toThrow();
  }
});
