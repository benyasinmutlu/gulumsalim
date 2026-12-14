import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { settings } from "../../db/schema/index";

export const badgeKinds = ["new", "bestseller", "low_stock"] as const;
export type BadgeKind = typeof badgeKinds[number];
const defaultPriority: BadgeKind[] = ["low_stock", "bestseller", "new"];
export const badgeRulesSchema = z.object({
  newDays: z.number().int().min(1).max(90).default(14),
  salesDays: z.number().int().min(1).max(180).default(30),
  minSales: z.number().int().min(1).max(10000).default(5),
  maxRank: z.number().int().min(1).max(20).default(5),
  stockBelow: z.number().int().min(2).max(100).default(5),
  priority: z.array(z.enum(badgeKinds)).length(3).refine((kinds) => new Set(kinds).size === 3).default(defaultPriority),
  hidden: z.array(z.enum(badgeKinds)).max(3).default([]),
});
type Rules = z.infer<typeof badgeRulesSchema>;
type Badge = { kind: BadgeKind; rank?: number };
type ProductFacts = {
  id: number; firstPublished: string | null; secondHand: boolean; stock: number;
  rank: number | null; sales: number | null; variants: { id: number; stock: number }[];
};

export function chooseBadge(product: ProductFacts, rules: Rules, now: number, variantStock = product.stock): Badge | null {
  const published = product.firstPublished === null ? NaN : Date.parse(product.firstPublished);
  const matches: Record<BadgeKind, boolean> = {
    new: published <= now && published > now - rules.newDays * 86_400_000,
    bestseller: product.sales !== null && product.sales >= rules.minSales && product.rank !== null && product.rank <= rules.maxRank,
    low_stock: !product.secondHand && variantStock > 0 && variantStock < rules.stockBelow,
  };
  const kind = rules.priority.find((candidate) => matches[candidate] && !rules.hidden.includes(candidate));
  if (!kind) return null;
  return kind === "bestseller" && product.rank !== null ? { kind, rank: product.rank } : { kind };
}

async function readRules(): Promise<Rules> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "homepage_discovery"));
  const config = row?.value as { badges?: unknown } | undefined;
  const parsed = badgeRulesSchema.safeParse(config?.badges ?? {});
  return parsed.success ? parsed.data : badgeRulesSchema.parse({});
}

export async function attachProductBadges<T extends { id: number }>(items: T[], includeVariants = false) {
  if (!items.length) return [];
  const rules = await readRules();
  const now = Date.now();
  const ids = sql.join(items.map(({ id }) => sql`${id}`), sql`, `);
  const cutoff = new Date(now - rules.salesDays * 86_400_000).toISOString();
  const { rows } = await db.execute<ProductFacts>(sql`
    WITH chosen AS (
      SELECT id, category_id, first_published_at, is_second_hand, stock FROM products
      WHERE id IN (${ids}) AND status = 'active'
    ), sales AS (
      SELECT p.id, p.category_id, sum(oi.quantity)::int AS quantity
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      JOIN products p ON p.id = oi.product_id JOIN vendors v ON v.id = p.vendor_id
      WHERE p.category_id IN (SELECT category_id FROM chosen)
        AND p.status = 'active' AND v.status = 'active'
        AND o.payment_status IN ('paid', 'refunded') AND o.paid_at >= ${cutoff}::timestamptz
        AND oi.vendor_status NOT IN ('cancelled', 'refunded')
        AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_item_id = oi.id AND r.status = 'refunded')
      GROUP BY p.id, p.category_id
    ), ranked AS (
      SELECT id, quantity, dense_rank() OVER (PARTITION BY category_id ORDER BY quantity DESC)::int AS rank
      FROM sales
    )
    SELECT c.id::text AS id, c.first_published_at::text AS "firstPublished", c.is_second_hand AS "secondHand",
      coalesce((SELECT sum(pv.stock)::int FROM product_variants pv WHERE pv.product_id = c.id), c.stock) AS stock,
      r.rank, r.quantity AS sales,
      coalesce((SELECT jsonb_agg(jsonb_build_object('id', pv.id, 'stock', pv.stock)) FROM product_variants pv WHERE pv.product_id = c.id), '[]') AS variants
    FROM chosen c LEFT JOIN ranked r USING (id)`);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  return items.map((item) => {
    const product = byId.get(item.id);
    return { ...item,
      badge: product ? chooseBadge(product, rules, now) : null,
      ...(includeVariants && product ? { variantBadges: Object.fromEntries(product.variants.map(({ id, stock }) => [id, chooseBadge(product, rules, now, stock)])) } : {}),
    };
  });
}
