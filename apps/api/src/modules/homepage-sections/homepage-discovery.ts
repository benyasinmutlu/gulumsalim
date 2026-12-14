import { categoryFilterSchema } from "../catalog/category-filters";
import { badgeRulesSchema } from "../catalog/product-badges";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { settings, vendors } from "../../db/schema/index";
import { listActiveCategories } from "../catalog/catalog.repository";
import { listLiveCampaignRows } from "../orders/campaign.repository";
import { listPublicCollections } from "../content/content.repository";

const key = "homepage_discovery";
const id = z.number().int().positive().safe();
const image = z.string().trim().max(1500).refine((url) =>
  /^\/(?:uploads|category-images)\/[a-zA-Z0-9_./-]+$/.test(url) && !url.split("/").includes("..")
  || /^https:\/\/[^\s/]+\/[^\s]*$/i.test(url));
const list = z.enum(["all", "newest", "sale", "best"]);
const internalPath = z.string().trim().max(600).refine(value => {
  if (!/^\/(?!\/)/.test(value) || /[\\\s\x00-\x1f]/.test(value)) return false;
  try {
    const url = new URL(value, "https://gulumsalim.com");
    const path = decodeURIComponent(url.pathname);
    return url.origin === "https://gulumsalim.com" && !/^\/(api|admin|_next|satici)(\/|$)/i.test(path)
      && !path.includes("//") && !path.includes("\\") && !path.includes("%");
  } catch { return false; }
}, "Geçerli bir site içi adres girin");
const target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("category"), value: id }),
  z.object({ kind: z.literal("collection"), value: z.string().max(180) }),
  z.object({ kind: z.literal("campaign"), value: id }),
  z.object({ kind: z.literal("store"), value: id }),
  z.object({ kind: z.literal("link"), value: internalPath }),
  z.object({ kind: z.literal("list"), value: list }),
]);
const date = z.string().datetime({ offset: true }).nullable().default(null);
const card = z.object({
  description: z.string().trim().max(140).optional(),
  editorial: z.boolean().optional(),
  title: z.string().trim().min(1).max(90), desktop: image, mobile: image,
  active: z.boolean(), startsAt: date, endsAt: date, target,
}).refine((value) => !value.startsAt || !value.endsAt || Date.parse(value.startsAt) < Date.parse(value.endsAt), {
  path: ["endsAt"], message: "Bitiş tarihi başlangıçtan sonra olmalı",
});
const schedule = z.object({ active: z.boolean(), startsAt: date, endsAt: date });
export const discoverySchema = z.object({
  stores: schedule.extend({ manual: z.boolean(), ids: z.array(id).max(20) }).optional(),
  tiers: z.array(schedule.extend({ percent: z.number().int().min(1).max(100), image })).max(12).optional(),
  filters: categoryFilterSchema.default({}),
  badges: badgeRulesSchema.default(badgeRulesSchema.parse({})),
  cards: z.array(card).max(18),
  shortcuts: z.array(z.object({ categoryId: id, image })).max(23)
    .refine((rows) => new Set(rows.map((row) => row.categoryId)).size === rows.length, "Kategori tekrar edemez"),
});
export type DiscoverySettings = z.infer<typeof discoverySchema>;

export async function readDiscovery() {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  const result = discoverySchema.safeParse(row?.value);
  return result.success ? result.data : null;
}

export async function discoveryTargets() {
  const [categories, collections, campaigns, stores] = await Promise.all([
    listActiveCategories(), listPublicCollections(), listLiveCampaignRows(),
    db.select({id:vendors.id, slug:vendors.storeSlug}).from(vendors).where(eq(vendors.status,"active")),
  ]);
  return {
    stores,
    categories: categories.map(({ id, name, slug, parentId, image }) => ({ id, name, slug, parentId, image })),
    collections: collections.map(({ href, title }) => ({ href, title })),
    campaigns: campaigns.map(({ id, name }) => ({ id, title: name, href: `/kampanyalar#kampanya-${id}` })),
  };
}

const defaultCovers: Record<string, string> = {
  elbise: "/category-images/catalog-cover-elbise.webp",
  giyim: "/category-images/catalog-cover-giyim.webp",
  aksesuar: "/category-images/catalog-cover-aksesuar.webp",
  cantalar: "/category-images/catalog-cover-cantalar.webp",
  ayakkabilar: "/category-images/catalog-cover-ayakkabilar.webp",
};

export function withCategoryShortcuts(config: DiscoverySettings | null, categories: Awaited<ReturnType<typeof discoveryTargets>>["categories"]) {
  const current = config ?? discoverySchema.parse({ cards: [], shortcuts: [] });
  const available = new Set(categories.map(({ id }) => id));
  const shortcuts = current.shortcuts.filter(({ categoryId }) => available.has(categoryId));
  const configured = new Set(shortcuts.map(({ categoryId }) => categoryId));
  const formerMenu = categories.filter(({ parentId }) => parentId === null).slice(0, 4);
  const dress = categories.find(({ slug }) => slug === "elbise");
  for (const category of [...(dress ? [dress] : []), ...formerMenu]) {
    const cover = defaultCovers[category.slug] ?? category.image;
    if (configured.has(category.id)) continue;
    shortcuts.push({ categoryId: category.id, image: cover ?? "/category-images/category-placeholder.webp" });
    configured.add(category.id);
  }
  return { ...current, shortcuts };
}

export function resolveDiscovery(config: DiscoverySettings | null, options: Awaited<ReturnType<typeof discoveryTargets>>, now = Date.now()) {
  const resolved = withCategoryShortcuts(config, options.categories);
  return {
    stores: resolved.stores && {
      ...resolved.stores,
      active: resolved.stores.active && (!resolved.stores.startsAt || Date.parse(resolved.stores.startsAt) <= now)
        && (!resolved.stores.endsAt || Date.parse(resolved.stores.endsAt) > now),
    },
    tiers: resolved.tiers?.filter((row) => row.active && (!row.startsAt || Date.parse(row.startsAt) <= now) && (!row.endsAt || Date.parse(row.endsAt) > now)),
    cards: resolved.cards.flatMap((card) => {
      if ((card.target.kind !== "campaign" && !card.editorial) || !card.active ||
          (card.startsAt && Date.parse(card.startsAt) > now) ||
          (card.endsAt && Date.parse(card.endsAt) <= now)) return [];
      const t = card.target;
      let href: string | undefined;
      switch (t.kind) {
        case "category": {
          const item = options.categories.find(c => c.id === t.value);
          if (item) href = "/" + item.slug;
          break;
        }
        case "store": {
          const store = options.stores.find(c => c.id === t.value);
          if (store) href = "/" + store.slug;
          break;
        }
        case "campaign": href = options.campaigns.find(c => c.id === t.value)?.href; break;
        case "collection": href = options.collections.find(c => c.href === t.value)?.href; break;
        case "link": href = t.value; break;
        case "list": href = { all:"/urunler", newest:"/urunler?sort=newest", sale:"/urunler?saleOnly=true", best:"/urunler?sort=best_selling" }[t.value]; break;
      }
      return href ? [{ title:card.title, description:card.description, desktop:card.desktop, mobile:card.mobile, href }] : [];
    }),
    shortcuts: resolved.shortcuts.flatMap((item) => {
      const category = options.categories.find((category) => category.id === item.categoryId);
      return category ? [{ id: category.id, name: category.name, slug: category.slug, image: item.image }] : [];
    }),
  };
}

export async function saveDiscovery(config: DiscoverySettings) {
  await db.insert(settings).values({ key, value: config })
    .onConflictDoUpdate({ target: settings.key, set: { value: config } });
  return config;
}
