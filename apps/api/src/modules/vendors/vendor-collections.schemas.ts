import { z } from "zod";

// bkz. mağaza denetimi VB-12: sort_order int4 - 2^31 üstü değer Postgres'te
// 22003 (out of range) ile 500'e dönüyordu.
const sortOrderSchema = z.coerce.number().int().min(-2147483648).max(2147483647);

export const collectionIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

export const createCollectionSchema = z.object({
  name: z.string().min(2),
  slug: z.string().min(2).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  description: z.string().optional(),
  sortOrder: sortOrderSchema.optional(),
  seoTitle: z.string().optional(),
  seoDescription: z.string().optional(),
});

export const updateCollectionSchema = createCollectionSchema.partial().extend({
  description: z.string().nullable().optional(),
  seoTitle: z.string().nullable().optional(),
  seoDescription: z.string().nullable().optional(),
  isActive: z.boolean().optional(),
});

export const addCollectionProductSchema = z.object({
  productId: z.coerce.number().int().positive(),
  sortOrder: sortOrderSchema.optional(),
});

export const moveCollectionProductSchema = z.object({
  direction: z.enum(["up", "down"]),
});

export const collectionProductParamsSchema = collectionIdParamsSchema.extend({
  productId: z.coerce.number().int().positive(),
});
