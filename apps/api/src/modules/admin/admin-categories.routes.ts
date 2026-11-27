import { FastifyPluginAsync } from "fastify";
import { InvalidImageError, saveImage } from "../../lib/image-upload";
import {
  CategoryHasChildrenError,
  CategoryHasProductsError,
  createCategory,
  deleteCategoryIfEmpty,
  findCategorySlugById,
  listCategoriesWithCounts,
  updateCategory,
  updateCategoryImage,
} from "./admin-categories.repository";
import { categoryIdParamsSchema, createCategorySchema, updateCategorySchema } from "./admin-categories.schemas";
import { isSeoSlugTaken } from "../homepage-sections/homepage-sections.repository";
import { isRootSlugReserved } from "../../lib/root-slugs";

// bkz. mağaza denetimi VB-2: kategoriler kök /{slug} adresinde yayınlanır ve
// bu ad alanını CMS sayfaları, mağazalar ve anasayfa bölümleriyle paylaşır.
const CATEGORY_SLUG_RESERVED_MESSAGE = "Bu kategori adresi sistem tarafından ayrılmış, başka bir adres seçin";
const CATEGORY_SLUG_TAKEN_MESSAGE = "Bu kategori adresi zaten bir sayfa, mağaza, kategori veya bölüm tarafından kullanılıyor";

const adminCategoriesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/categories", { preHandler: app.requireAdmin }, async (_request, reply) => {
    return reply.send(await listCategoriesWithCounts());
  });

  app.post("/admin/categories", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const input = createCategorySchema.parse(request.body);
    if (isRootSlugReserved(input.slug)) {
      return reply.status(409).send({ error: { message: CATEGORY_SLUG_RESERVED_MESSAGE } });
    }
    if (await isSeoSlugTaken(input.slug)) {
      return reply.status(409).send({ error: { message: CATEGORY_SLUG_TAKEN_MESSAGE } });
    }
    return reply.status(201).send(await createCategory(input));
  });

  app.patch("/admin/categories/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = categoryIdParamsSchema.parse(request.params);
    const input = updateCategorySchema.parse(request.body);
    // Yalnız slug gerçekten değişiyorsa kontrol edilir - mevcut (ör. eski,
    // ayrılmış kelimeyle çakışan) bir kategorinin diğer alanları yine
    // düzenlenebilsin.
    if (input.slug !== undefined) {
      const currentSlug = await findCategorySlugById(id);
      if (currentSlug === null) return reply.status(404).send({ error: { message: "Kategori bulunamadı" } });
      if (input.slug !== currentSlug) {
        if (isRootSlugReserved(input.slug)) {
          return reply.status(409).send({ error: { message: CATEGORY_SLUG_RESERVED_MESSAGE } });
        }
        if (await isSeoSlugTaken(input.slug, { categoryId: id })) {
          return reply.status(409).send({ error: { message: CATEGORY_SLUG_TAKEN_MESSAGE } });
        }
      }
    }
    const row = await updateCategory(id, input);
    if (!row) return reply.status(404).send({ error: { message: "Kategori bulunamadı" } });
    return reply.send(row);
  });

  app.delete("/admin/categories/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = categoryIdParamsSchema.parse(request.params);
    try {
      const deleted = await deleteCategoryIfEmpty(id);
      if (!deleted) return reply.status(404).send({ error: { message: "Kategori bulunamadı" } });
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof CategoryHasProductsError) {
        return reply.status(409).send({ error: { message: "Bu kategoride ürünler var, önce onları taşıyın" } });
      }
      if (err instanceof CategoryHasChildrenError) {
        return reply.status(409).send({ error: { message: "Bu kategorinin alt kategorileri var, önce onları silin/taşıyın" } });
      }
      throw err;
    }
  });

  app.post("/admin/categories/:id/image", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = categoryIdParamsSchema.parse(request.params);
    const file = await request.file();
    if (!file) return reply.status(400).send({ error: { message: "Görsel dosyası gerekli" } });
    const buffer = await file.toBuffer();
    try {
      const image = await saveImage("categories", buffer, file.mimetype);
      const row = await updateCategoryImage(id, image);
      if (!row) return reply.status(404).send({ error: { message: "Kategori bulunamadı" } });
      return reply.send(row);
    } catch (err) {
      if (err instanceof InvalidImageError) {
        return reply.status(400).send({ error: { message: err.message } });
      }
      throw err;
    }
  });
};

export default adminCategoriesRoutes;
