import { InvalidImageError, saveImage } from "../../lib/image-upload";
import { discoverySchema, discoveryTargets, readDiscovery, saveDiscovery, withCategoryShortcuts } from "../homepage-sections/homepage-discovery";
import { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import {
  addSectionBanner,
  deleteSection,
  findSectionById,
  insertSection,
  isSeoSlugTaken,
  listAllSections,
  listSectionBanners,
  removeSectionBanner,
  reorderSectionBanners,
  updateSection,
} from "../homepage-sections/homepage-sections.repository";
import { previewSectionConfig } from "../homepage-sections/homepage-sections.service";
import {
  createSectionSchema,
  sectionBannerBodySchema,
  sectionBannerReorderSchema,
  sectionIdParamsSchema,
  updateSectionSchema,
} from "./admin-homepage-sections.schemas";
import { isRootSlugReserved } from "../../lib/root-slugs";

// bkz. mağaza denetimi VB-2: statik rotalar/eski kategori yönlendirmeleri
// [slug] yakalayıcısından önce eşleştiği için bu adreslerde bölüm hiç açılmaz.
const SECTION_SLUG_RESERVED_MESSAGE = "Bu SEO adresi sistem tarafından ayrılmış, başka bir adres seçin";

const previewSchema = z.object({
  algoType: z.string(),
  config: z.record(z.string(), z.unknown()).default({}),
  sectionId: z.number().int().positive().optional(),
});

const adminHomepageSectionsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/homepage-discovery", { preHandler: app.requireAdmin }, async () => {
    const [config, options] = await Promise.all([readDiscovery(), discoveryTargets()]);
    return {
      config: withCategoryShortcuts(config, options.categories),
      options: {
        ...options,
        requiredCategoryIds: withCategoryShortcuts(null, options.categories).shortcuts.map(({ categoryId }) => categoryId),
      },
    };
  });
  app.post("/admin/homepage-discovery/image", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const file = await request.file({ limits: { fileSize: 12 * 1024 * 1024, files: 1 } });
    if (!file) return reply.status(400).send({ error: { message: "Görsel seçin." } });
    try {
      return { image: await saveImage("site/homepage-discovery", await file.toBuffer(), file.mimetype) };
    } catch (error) {
      if (error instanceof InvalidImageError) return reply.status(400).send({ error: { message: error.message } });
      throw error;
    }
  });
  app.patch("/admin/homepage-discovery", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request) => {
    const input = discoverySchema.parse(request.body);
    const { categories } = await discoveryTargets();
    return saveDiscovery(discoverySchema.parse(withCategoryShortcuts(input, categories)));
  });

  app.get("/admin/homepage-sections", { preHandler: app.requireAdmin }, async (_request, reply) => {
    return reply.send(await listAllSections());
  });

  app.post(
    "/admin/homepage-sections",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const input = createSectionSchema.parse(request.body);
      if (input.seoSlug && isRootSlugReserved(input.seoSlug)) {
        return reply.status(409).send({ error: { message: SECTION_SLUG_RESERVED_MESSAGE } });
      }
      if (input.seoSlug && (await isSeoSlugTaken(input.seoSlug))) {
        return reply.status(409).send({ error: { message: "Bu SEO adresi zaten kullanılıyor" } });
      }
      const section = await insertSection(input);
      return reply.status(201).send(section);
    },
  );

  app.patch(
    "/admin/homepage-sections/:id",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      const input = updateSectionSchema.parse(request.body);
      // Ayrılmış kelime kontrolü yalnız adres değiştiğinde (mevcut bir bölüm
      // aynı adresle yeniden kaydedilebilsin).
      if (input.seoSlug && isRootSlugReserved(input.seoSlug)) {
        const current = await findSectionById(id);
        if (current && current.seoSlug !== input.seoSlug) {
          return reply.status(409).send({ error: { message: SECTION_SLUG_RESERVED_MESSAGE } });
        }
      }
      if (input.seoSlug && (await isSeoSlugTaken(input.seoSlug, id))) {
        return reply.status(409).send({ error: { message: "Bu SEO adresi zaten kullanılıyor" } });
      }
      const updated = await updateSection(id, input);
      if (!updated) {
        return reply.status(404).send({ error: { message: "Bölüm bulunamadı" } });
      }
      return reply.send(updated);
    },
  );

  app.delete(
    "/admin/homepage-sections/:id",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      const deleted = await deleteSection(id);
      if (!deleted) {
        return reply.status(404).send({ error: { message: "Bölüm bulunamadı" } });
      }
      return reply.send({ ok: true });
    },
  );

  // homepage-sections.php'deki "Kampanya Bannerları" bölümüne özel banner
  // seçimi/sıralaması - bkz. homepage-sections.repository.ts.
  app.get(
    "/admin/homepage-sections/:id/banners",
    { preHandler: app.requireAdmin },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      // bkz. mağaza denetimi VB-3: admin, yayında olmayanlar dahil bölüme
      // bağlı tüm bannerları görür (kaldırabilmek için).
      return reply.send(await listSectionBanners(id, { includeUnpublished: true }));
    },
  );

  app.post(
    "/admin/homepage-sections/:id/banners",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      const { bannerId } = sectionBannerBodySchema.parse(request.body);
      await addSectionBanner(id, bannerId);
      return reply.status(201).send({ ok: true });
    },
  );

  app.delete(
    "/admin/homepage-sections/:id/banners/:bannerId",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      const { bannerId } = request.params as { bannerId: string };
      await removeSectionBanner(id, Number(bannerId));
      return reply.send({ ok: true });
    },
  );

  app.post(
    "/admin/homepage-sections/:id/banners/reorder",
    { preHandler: [app.requireAdmin, app.csrfProtection] },
    async (request, reply) => {
      const { id } = sectionIdParamsSchema.parse(request.params);
      const { bannerIds } = sectionBannerReorderSchema.parse(request.body);
      await reorderSectionBanners(id, bannerIds);
      return reply.send({ ok: true });
    },
  );

  // homepage-preview-render.php'nin karşılığı - admin panelde henüz
  // kaydedilmemiş form değerleriyle canlı önizleme.
  app.post("/admin/homepage-sections/preview", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { algoType, config, sectionId } = previewSchema.parse(request.body);
    const result = await previewSectionConfig(app.redis, undefined, algoType, config, sectionId);
    return reply.send(result);
  });
};

export default adminHomepageSectionsRoutes;
