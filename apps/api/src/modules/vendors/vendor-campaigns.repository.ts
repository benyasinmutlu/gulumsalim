import { and, asc, eq, gte, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { campaigns, categories, products } from "../../db/schema/index";

// Satıcının ürünlerini etkileyen, şu an yürürlükteki ya da başlayacak
// kampanyalar (salt okunur). Mağaza kampanyalarını yalnız admin oluşturur ve
// satıcı finansmanlı kampanyada indirim satıcının hakedişinden düşer (bkz.
// order_items.campaign_discount); satıcı bunları panelde görebilmeli.
// Kapsam eşleşmesi campaign.service.ts matchesItem ile aynıdır: tümü, bu
// mağaza, mağazanın bir ürününün bulunduğu kategori (tam eşleşme) ya da
// mağazanın bir ürünü.
export async function listVendorAffectingCampaigns(vendorId: number, now = new Date()) {
  const rows = await db
    .select({
      id: campaigns.id,
      name: campaigns.name,
      type: campaigns.type,
      scope: campaigns.scope,
      value: campaigns.value,
      minOrderAmount: campaigns.minOrderAmount,
      startsAt: campaigns.startsAt,
      endsAt: campaigns.endsAt,
      fundedBy: campaigns.fundedBy,
      categoryName: categories.name,
      productName: products.name,
      // Kampanyanın kapsadığı, şu an yayında olan ürün sayısı.
      activeProductCount: sql<number>`(
        SELECT count(*) FROM "products" p
        WHERE p.vendor_id = ${vendorId} AND p.status = 'active'
          AND (
            ${campaigns.scope} IN ('all', 'vendor')
            OR (${campaigns.scope} = 'category' AND p.category_id = ${campaigns.scopeId})
            OR (${campaigns.scope} = 'product' AND p.id = ${campaigns.scopeId})
          )
      )`.mapWith(Number),
    })
    .from(campaigns)
    .leftJoin(categories, and(eq(campaigns.scope, "category"), eq(categories.id, campaigns.scopeId)))
    .leftJoin(products, and(eq(campaigns.scope, "product"), eq(products.id, campaigns.scopeId)))
    .where(and(
      eq(campaigns.isActive, true),
      or(isNull(campaigns.endsAt), gte(campaigns.endsAt, now)),
      or(
        eq(campaigns.scope, "all"),
        and(eq(campaigns.scope, "vendor"), eq(campaigns.scopeId, vendorId)),
        and(
          eq(campaigns.scope, "category"),
          sql`EXISTS (SELECT 1 FROM "products" p WHERE p.vendor_id = ${vendorId} AND p.category_id = ${campaigns.scopeId})`,
        ),
        and(eq(campaigns.scope, "product"), eq(products.vendorId, vendorId)),
      ),
    ))
    .orderBy(asc(campaigns.startsAt), asc(campaigns.id));

  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    type: row.type,
    scope: row.scope,
    // Kapsamın satıcıya gösterilecek adı (kategori / ürün adı).
    scopeLabel: row.scope === "category" ? row.categoryName : row.scope === "product" ? row.productName : null,
    value: Number(row.value),
    minOrderAmount: row.minOrderAmount === null ? null : Number(row.minOrderAmount),
    startsAt: row.startsAt?.toISOString() ?? null,
    endsAt: row.endsAt?.toISOString() ?? null,
    fundedBy: row.fundedBy === "platform" ? ("platform" as const) : ("vendor" as const),
    state: row.startsAt && row.startsAt.getTime() > now.getTime() ? ("upcoming" as const) : ("active" as const),
    activeProductCount: row.activeProductCount,
  }));
}

export type VendorAffectingCampaign = Awaited<ReturnType<typeof listVendorAffectingCampaigns>>[number];
