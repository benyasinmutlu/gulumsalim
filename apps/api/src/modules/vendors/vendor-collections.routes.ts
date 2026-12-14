import { FastifyPluginAsync } from "fastify";
import { InvalidImageError, saveImage } from "../../lib/image-upload";
import { isUniqueViolation } from "../../lib/pg-errors";
import {
  addProductToCollection,
  createCollection,
  deleteCollection,
  findVendorCollection,
  listCollectionProducts,
  listVendorCollections,
  removeProductFromCollection,
  moveCollectionProduct,
  updateCollection,
  updateCollectionImage,
} from "./vendor-collections.repository";
import {
  addCollectionProductSchema,
  collectionIdParamsSchema,
  collectionProductParamsSchema,
  createCollectionSchema,
  moveCollectionProductSchema,
  updateCollectionSchema,
} from "./vendor-collections.schemas";
import { findVendorProduct } from "./vendor-products.repository";

const vendorCollectionsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/vendor/collections", { preHandler: app.requireVendor }, async (request, reply) => {
    return reply.send(await listVendorCollections(request.session.vendorId!));
  });

  app.post("/vendor/collections", { preHandler: [app.requireVendor, app.csrfProtection] }, async (request, reply) => {
    const input = createCollectionSchema.parse(request.body);
    try {
      return reply.status(201).send(await createCollection(request.session.vendorId!, input));
    } catch (err) {
      // bkz. mağaza denetimi VB-12: drizzle sürücü hatasını DrizzleQueryError
      // içine sardığı için düz err.code kontrolü hiç eşleşmiyordu (500).
      if (isUniqueViolation(err)) {
        return reply.status(409).send({ error: { message: "Bu adreste bir koleksiyon zaten var" } });
      }
      throw err;
    }
  });

  app.patch(
    "/vendor/collections/:id",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = collectionIdParamsSchema.parse(request.params);
      const input = updateCollectionSchema.parse(request.body);
      let row;
      try {
        row = await updateCollection(request.session.vendorId!, id, input);
      } catch (err) {
        if (isUniqueViolation(err)) {
          return reply.status(409).send({ error: { message: "Bu adreste bir koleksiyon zaten var" } });
        }
        throw err;
      }
      if (!row) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      return reply.send(row);
    },
  );

  // vendor/collections.php'deki "Kapak Görseli" alanının karşılığı -
  // önceki denetimde bu uç nokta hiç yoktu (bkz. kullanıcı geri bildirimi:
  // "koleksiyon resmini seçemiyorum").
  app.post(
    "/vendor/collections/:id/image",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = collectionIdParamsSchema.parse(request.params);
      const collection = await findVendorCollection(request.session.vendorId!, id);
      if (!collection) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      const file = await request.file();
      if (!file) return reply.status(400).send({ error: { message: "Görsel dosyası gerekli" } });
      const buffer = await file.toBuffer();
      try {
        const image = await saveImage(`collections/${request.session.vendorId}`, buffer, file.mimetype);
        const row = await updateCollectionImage(request.session.vendorId!, id, image);
        return reply.send(row);
      } catch (err) {
        if (err instanceof InvalidImageError) {
          return reply.status(400).send({ error: { message: err.message } });
        }
        throw err;
      }
    },
  );

  app.delete(
    "/vendor/collections/:id",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = collectionIdParamsSchema.parse(request.params);
      const deleted = await deleteCollection(request.session.vendorId!, id);
      if (!deleted) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      return reply.send({ ok: true });
    },
  );

  app.get(
    "/vendor/collections/:id/products",
    { preHandler: app.requireVendor },
    async (request, reply) => {
      const { id } = collectionIdParamsSchema.parse(request.params);
      const collection = await findVendorCollection(request.session.vendorId!, id);
      if (!collection) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      return reply.send(await listCollectionProducts(id));
    },
  );

  app.post(
    "/vendor/collections/:id/products",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id } = collectionIdParamsSchema.parse(request.params);
      const collection = await findVendorCollection(request.session.vendorId!, id);
      if (!collection) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      const { productId, sortOrder } = addCollectionProductSchema.parse(request.body);
      // Koleksiyonun mağazaya ait olması tek başına yeterli değil; eklenen ürün de
      // aynı mağazaya ait olmalı. Aksi halde bir satıcı başka satıcının ürününü ID
      // tahmin ederek kendi vitrini içinde yönetebiliyordu.
      const product = await findVendorProduct(request.session.vendorId!, productId);
      if (!product) return reply.status(404).send({ error: { message: "Ürün bulunamadı" } });
      const row = await addProductToCollection(id, productId, sortOrder);
      if (!row) return reply.status(409).send({ error: { message: "Ürün zaten bu koleksiyonda" } });
      return reply.status(201).send(row);
    },
  );

  app.delete(
    "/vendor/collections/:id/products/:productId",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, productId } = collectionProductParamsSchema.parse(request.params);
      const collection = await findVendorCollection(request.session.vendorId!, id);
      if (!collection) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      const removed = await removeProductFromCollection(id, productId);
      if (!removed) return reply.status(404).send({ error: { message: "Ürün bu koleksiyonda bulunamadı" } });
      return reply.send({ ok: true });
    },
  );

  // bkz. kullanıcı isteği: "hangi ürünler olacak vs vs gibi bir çok
  // detay olmalı" - koleksiyon vitrinindeki ürün sırası artık satıcı
  // tarafından değiştirilebilir.
  app.post(
    "/vendor/collections/:id/products/:productId/move",
    { preHandler: [app.requireVendor, app.csrfProtection] },
    async (request, reply) => {
      const { id, productId } = collectionProductParamsSchema.parse(request.params);
      const collection = await findVendorCollection(request.session.vendorId!, id);
      if (!collection) return reply.status(404).send({ error: { message: "Koleksiyon bulunamadı" } });
      const { direction } = moveCollectionProductSchema.parse(request.body);
      const moved = await moveCollectionProduct(id, productId, direction);
      if (!moved) return reply.status(404).send({ error: { message: "Ürün bu koleksiyonda bulunamadı" } });
      return reply.send(await listCollectionProducts(id));
    },
  );
};

export default vendorCollectionsRoutes;
