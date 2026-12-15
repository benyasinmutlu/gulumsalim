import { maxReviewBytes, normalizeReviewPhoto } from "./review-photo";
import { reviewIdParamsSchema } from "./reviews.schemas";
import { reviewPhoto, findReviewableOrderItem } from "./reviews.repository";
import { FastifyPluginAsync } from "fastify";
import { findActiveProductIdBySlug } from "../catalog/catalog.repository";
import { getReviewSummary, listApprovedReviews, listPendingReviewItems, listReviewsByCustomer } from "./reviews.repository";
import { createReviewSchema } from "./reviews.schemas";
import { AlreadyReviewedError, NotPurchasedError, submitReview } from "./reviews.service";

const reviewsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/reviews/:id/photo",async (request, reply) => {
    const photo = await reviewPhoto(reviewIdParamsSchema.parse(request.params).id);
    reply.header("Cache-Control","private, no-store");
    return photo ? reply.type("image/webp").send(photo) : reply.code(404).send();
  });

  app.get("/my/reviews", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listReviewsByCustomer(request.session.customerId!));
  });

  app.get("/my/pending-reviews", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listPendingReviewItems(request.session.customerId!));
  });

  app.get("/products/:slug/reviews", async (request, reply) => {
    const { slug } = request.params as { slug: string };
    const product = await findActiveProductIdBySlug(slug);
    if (!product) {
      return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
    }
    const [reviews, summary] = await Promise.all([
      listApprovedReviews(product.id),
      getReviewSummary(product.id),
    ]);
    return reply.send({ reviews, summary });
  });

  app.post(
    "/products/:slug/reviews",
    { preHandler: [app.requireCustomer, app.csrfProtection] },
    async (request, reply) => {
      const { slug } = request.params as { slug: string };
      const product = await findActiveProductIdBySlug(slug);
      if (!product) {
        return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
      }
      let payload: unknown = request.body;
      let photoWebp: string | undefined;
      if (request.isMultipart()) {
        // Fotoğraf çözme (sharp) pahalı: puan/yorum doğrulaması ve
        // "değerlendirilebilir teslimat var mı / zaten değerlendirildi mi"
        // kontrolü önce yapılır, görsel yalnız kabul edilecek bir istek için
        // çözülür (aksi halde reddedilecek isteklerle CPU tüketilebiliyordu).
        if (!await findReviewableOrderItem(request.session.customerId!,product.id)) {
          return reply.code(403).send({error:{message:"Değerlendirilebilir teslimat bulunamadı."}});
        }
        const photoError = {error:{message:"Fotoğraf yüklenemedi. En fazla 5 MB JPEG, PNG veya WebP seçin."}};
        let upload: { bytes: Buffer; mimetype: string };
        try {
          const file = await request.file({limits:{files:1,fields:2,fileSize:maxReviewBytes}});
          if (!file || file.fieldname !== "file") throw new Error();
          const bytes = await file.toBuffer();
          if (file.file.truncated) throw new Error();
          const {rating,comment} = file.fields;
          payload = {rating:Number(rating && "value" in rating ? rating.value : 0),
            comment:comment && "value" in comment ? comment.value : undefined};
          upload = {bytes,mimetype:file.mimetype};
        } catch {
          return reply.code(400).send(photoError);
        }
        createReviewSchema.parse(payload);
        try {
          photoWebp = await normalizeReviewPhoto(upload.bytes,upload.mimetype);
        } catch {
          return reply.code(400).send(photoError);
        }
      }
      const input = createReviewSchema.parse(payload);
      try {
        const review = await submitReview(request.session.customerId!, product.id, {...input,photoWebp});
        return reply.status(201).send(review);
      } catch (err) {
        if (err instanceof NotPurchasedError) {
          return reply
            .status(403)
            .send({ error: { message: "Bu ürünü değerlendirmek için önce satın alıp teslim almış olmalısınız" } });
        }
        if (err instanceof AlreadyReviewedError) {
          return reply.status(409).send({ error: { message: "Bu siparişi zaten değerlendirdiniz" } });
        }
        throw err;
      }
    },
  );
};

export default reviewsRoutes;
