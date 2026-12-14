import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { categories, settings } from "../../db/schema/index";

export const featureKeys = ["Boy", "Kol", "Yaka", "Kalıp", "Materyal", "Desen", "Cinsiyet", "Kumaş tipi", "Kol boyu", "Kol tipi", "Yaka tipi", "Siluet", "Sezon", "Kullanım ortamı", "Çanta tipi"] as const;
export const commonFilterKeys = ["Fiyat", "Beden", "Renk", "Kondisyon", "İndirim", "Puan"] as const;
const allFilters = z.enum([...commonFilterKeys, ...featureKeys]);
const key = z.enum(featureKeys);
export const categoryFilterSchema = z.record(z.string().regex(/^\d+$/), z.array(allFilters).max(commonFilterKeys.length + featureKeys.length)
  .refine((items) => new Set(items).size === items.length));
const selections = z.partialRecord(key, z.array(z.string().trim().min(1).max(80)).max(12).min(1));

export function parseFeatureSelections(input: string | undefined): Record<string, string[]> {
  if (!input) return {};
  try {
    const result = selections.safeParse(JSON.parse(input));
    return result.success ? result.data : {};
  } catch { return {}; }
}

export async function fieldsForCategory(id: number) {
  const [[row], tree] = await Promise.all([
    db.select({ value: settings.value }).from(settings).where(eq(settings.key, "homepage_discovery")),
    db.select({ id: categories.id, parentId: categories.parentId, slug: categories.slug }).from(categories),
  ]);
  const parsed = categoryFilterSchema.safeParse((row?.value as { filters?: unknown } | undefined)?.filters ?? {});
  const rules = parsed.success ? parsed.data : {};
  const byId = new Map(tree.map((category) => [category.id, category]));
  const visited = new Set<number>();
  let current = byId.get(id);
  while (current && !visited.has(current.id)) {
    visited.add(current.id);
    const configured = rules[String(current.id)];
    if (configured) return configured;
    if (current.slug === "elbise") return [...commonFilterKeys, ...featureKeys.filter(key => key !== "Çanta tipi")];
    if (current.slug === "cantalar") return [...commonFilterKeys, "Materyal", "Çanta tipi"];
    if (current.slug === "ayakkabilar") return [...commonFilterKeys, "Materyal", "Sezon"];
    if (current.slug === "giyim") return [...commonFilterKeys, ...featureKeys.filter(key => key !== "Çanta tipi")];
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return [];
}

export function featureFilterTokens(attributes: Record<string, string>) {
  return featureKeys.flatMap((key) => {
    const value = attributes[key]?.trim();
    return value && value.length <= 80 ? [JSON.stringify([key, value])] : [];
  });
}
