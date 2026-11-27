import { z } from "zod";
import { publicLinkUrlSchema } from "../../lib/public-url";

// bkz. mağaza denetimi VB-12: integer (int4) kolonlara giden sayılar
// sınırlanır - 2^31 üstü değer Postgres'te 22003 (out of range) ile 500'e
// dönüyordu. Döngü süresi için makul bir üst sınır (1 saat) yeterli.
const int4Schema = z.coerce.number().int().min(-2147483648).max(2147483647);
const rotateSecondsSchema = z.coerce.number().int().positive().max(3600);

// Oluşturma isteklerinde görsel multipart gövdede, diğer alanlar query
// string'de taşınır - tek bir multipart isteğinde hem dosya hem metin
// alanlarını güvenilir şekilde ayrıştırmak yerine bu daha basit yol
// tercih edildi.
export const createSliderQuerySchema = z.object({
  linkUrl: publicLinkUrlSchema.optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  buttonText: z.string().optional(),
  textColor: z.string().optional(),
  textPosition: z.enum(["left", "center", "right"]).optional(),
});

export const updateSliderSchema = z.object({
  linkUrl: publicLinkUrlSchema.optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  buttonText: z.string().optional(),
  textColor: z.string().optional(),
  textPosition: z.enum(["left", "center", "right"]).optional(),
  sortOrder: int4Schema.optional(),
  isActive: z.coerce.boolean().optional(),
});

const bannerAnimStyleSchema = z.enum(["none", "fade-up", "zoom-in", "slide-left", "fade"]);

export const createPromoBannerQuerySchema = z.object({
  title: z.string().min(1),
  linkUrl: publicLinkUrlSchema.optional(),
  linkType: z.enum(["url", "category", "vendor", "all_vendors", "collection"]).optional(),
  animStyle: bannerAnimStyleSchema.optional(),
  subtitle: z.string().optional(),
  buttonText: z.string().optional(),
  textColor: z.string().optional(),
  rotateSeconds: rotateSecondsSchema.optional(),
});

export const updatePromoBannerSchema = z.object({
  title: z.string().min(1).optional(),
  linkUrl: publicLinkUrlSchema.nullable().optional(),
  linkType: z.enum(["url", "category", "vendor", "all_vendors", "collection"]).optional(),
  animStyle: bannerAnimStyleSchema.optional(),
  subtitle: z.string().nullable().optional(),
  buttonText: z.string().nullable().optional(),
  textColor: z.string().nullable().optional(),
  rotateSeconds: rotateSecondsSchema.optional(),
  sortOrder: int4Schema.optional(),
  isActive: z.coerce.boolean().optional(),
});

export const contentIdParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
});
