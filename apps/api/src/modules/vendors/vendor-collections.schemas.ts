import { z } from "zod";

// bkz. mağaza denetimi VB-12: sort_order int4 - 2^31 üstü değer Postgres'te
// 22003 (out of range) ile 500'e dönüyordu.
const sortOrderSchema = z.coerce.number().int().min(-2147483648).max(2147483647);

export const collectionIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});

// bkz. mağaza denetimi VB-13: metin alanlarına cömert üst sınırlar
// (satıcı profilindeki seoTitle/seoDescription ve about ile aynı ölçek).
const COLLECTION_NAME_MAX = 150;
const COLLECTION_DESCRIPTION_MAX = 2000;
const COLLECTION_SEO_TITLE_MAX = 255;
const COLLECTION_SEO_DESCRIPTION_MAX = 500;

export const createCollectionSchema = z.object({
  name: z.string().min(2).max(COLLECTION_NAME_MAX),
  slug: z.string().min(2).regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  description: z.string().max(COLLECTION_DESCRIPTION_MAX).optional(),
  sortOrder: sortOrderSchema.optional(),
  seoTitle: z.string().max(COLLECTION_SEO_TITLE_MAX).optional(),
  seoDescription: z.string().max(COLLECTION_SEO_DESCRIPTION_MAX).optional(),
});

export const updateCollectionSchema = createCollectionSchema.partial().extend({
  description: z.string().max(COLLECTION_DESCRIPTION_MAX).nullable().optional(),
  seoTitle: z.string().max(COLLECTION_SEO_TITLE_MAX).nullable().optional(),
  seoDescription: z.string().max(COLLECTION_SEO_DESCRIPTION_MAX).nullable().optional(),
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
