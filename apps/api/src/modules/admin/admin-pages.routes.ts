import { FastifyPluginAsync } from "fastify";
import { deletePage, findPageById, findPageBySlug, insertPage, listPages, updatePage } from "./admin-pages.repository";
import { createPageSchema, pageIdParamsSchema, updatePageSchema } from "./admin-pages.schemas";
import { isSeoSlugTaken } from "../homepage-sections/homepage-sections.repository";
import { isRootSlugReserved } from "../../lib/root-slugs";

// bkz. mağaza denetimi VB-2: CMS sayfaları kök /{slug} ad alanını mağazalar,
// kategoriler ve anasayfa bölümleriyle paylaşır; statik rotalar/eski kategori
// yönlendirmeleri ise sayfanın hiç açılmamasına yol açar.
const PAGE_SLUG_RESERVED_MESSAGE = "Bu sayfa adresi sistem tarafından ayrılmış, başka bir adres seçin";
const PAGE_SLUG_TAKEN_MESSAGE = "Bu sayfa adresi zaten bir mağaza, kategori veya bölüm tarafından kullanılıyor";

const adminPagesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/pages", { preHandler: app.requireAdmin }, async (_request, reply) => {
    return reply.send(await listPages());
  });

  app.post("/admin/pages", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const input = createPageSchema.parse(request.body);
    const existing = await findPageBySlug(input.slug);
    if (existing) {
      return reply.status(409).send({ error: { message: "Bu sayfa adresi zaten kullanılıyor" } });
    }
    if (isRootSlugReserved(input.slug)) {
      return reply.status(409).send({ error: { message: PAGE_SLUG_RESERVED_MESSAGE } });
    }
    if (await isSeoSlugTaken(input.slug)) {
      return reply.status(409).send({ error: { message: PAGE_SLUG_TAKEN_MESSAGE } });
    }
    const page = await insertPage(input);
    return reply.status(201).send(page);
  });

  app.patch("/admin/pages/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = pageIdParamsSchema.parse(request.params);
    const input = updatePageSchema.parse(request.body);

    if (input.slug) {
      const existing = await findPageBySlug(input.slug);
      if (existing && existing.id !== id) {
        return reply.status(409).send({ error: { message: "Bu sayfa adresi zaten kullanılıyor" } });
      }
      // Ad alanı kontrolü yalnız slug değiştiğinde - mevcut sayfanın
      // içeriği slug'ı aynen geri gönderen formla düzenlenebilsin.
      const current = await findPageById(id);
      if (!current) {
        return reply.status(404).send({ error: { message: "Sayfa bulunamadı" } });
      }
      if (current.slug !== input.slug) {
        if (isRootSlugReserved(input.slug)) {
          return reply.status(409).send({ error: { message: PAGE_SLUG_RESERVED_MESSAGE } });
        }
        if (await isSeoSlugTaken(input.slug, { pageId: id })) {
          return reply.status(409).send({ error: { message: PAGE_SLUG_TAKEN_MESSAGE } });
        }
      }
    }

    const updated = await updatePage(id, input);
    if (!updated) {
      return reply.status(404).send({ error: { message: "Sayfa bulunamadı" } });
    }
    return reply.send(updated);
  });

  app.delete("/admin/pages/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = pageIdParamsSchema.parse(request.params);
    const deleted = await deletePage(id);
    if (!deleted) {
      return reply.status(404).send({ error: { message: "Sayfa bulunamadı" } });
    }
    return reply.send({ ok: true });
  });
};

export default adminPagesRoutes;
