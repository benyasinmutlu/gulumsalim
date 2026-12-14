import { removeReviewPhoto, reviewPhoto } from "../reviews/reviews.repository";
import { syncProductToIndexInBackground } from "../catalog/search-index.service";
import { FastifyPluginAsync } from "fastify";
import { countReviewsByStatus, listAllReviews } from "../reviews/reviews.repository";
import { moderateProductReview, removeProductReview } from "../reviews/reviews.service";
import { moderateReviewSchema, reviewIdParamsSchema, reviewListQuerySchema } from "../reviews/reviews.schemas";

const STATUS_MAP = { approve: "approved", reject: "rejected", unapprove: "pending" } as const;

const adminReviewsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/reviews/:id/photo",{preHandler:app.requireAdmin},async (request,reply)=>{
    const photo = await reviewPhoto(reviewIdParamsSchema.parse(request.params).id,true);
    reply.header("Cache-Control","private, no-store");
    return photo ? reply.type("image/webp").send(photo) : reply.code(404).send();
  });
  app.delete("/admin/reviews/:id/photo",{preHandler:[app.requireAdmin,app.csrfProtection]},async (request,reply)=>{
    const productId = await removeReviewPhoto(reviewIdParamsSchema.parse(request.params).id);
    if (!productId) return reply.code(404).send();
    syncProductToIndexInBackground(productId,"review photo removed");
    return {ok:true};
  });
  app.get("/admin/reviews", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status } = reviewListQuerySchema.parse(request.query);
    const [items, counts] = await Promise.all([listAllReviews(status), countReviewsByStatus()]);
    return reply.send({ items, counts });
  });

  app.patch("/admin/reviews/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    const { action } = moderateReviewSchema.parse(request.body);
    const updated = await moderateProductReview(id, STATUS_MAP[action]);
    if (!updated) {
      return reply.status(404).send({ error: { message: "Değerlendirme bulunamadı" } });
    }
    return reply.send({ ok: true });
  });

  app.delete("/admin/reviews/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = reviewIdParamsSchema.parse(request.params);
    const deleted = await removeProductReview(id);
    if (!deleted) {
      return reply.status(404).send({ error: { message: "Değerlendirme bulunamadı" } });
    }
    return reply.send({ ok: true });
  });
};

export default adminReviewsRoutes;
