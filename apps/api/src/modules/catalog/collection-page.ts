import { z } from "zod";

const pageQuery = z.object({ offset: z.coerce.number().int().min(0).safe().optional() });

export function collectionPage<T>(products: T[], query: unknown) {
  const { offset } = pageQuery.parse(query ?? {});
  if (offset === undefined) return { products };
  const end = offset + 12;
  return {
    products: products.slice(offset, end),
    total: products.length,
    nextCursor: end < products.length ? String(end) : null,
  };
}
