import { FastifyPluginAsync } from "fastify";
import { deleteObject } from "../../lib/storage";
import { recordAdminAction } from "./admin-audit.repository";
import { countVendorsByStatus, countVendorsByType, listVendorsByStatus, updateVendorCommission } from "./admin-vendors.repository";
import {
  updateVendorCommissionSchema,
  updateVendorLegalIdentitySchema,
  updateVendorStatusSchema,
  vendorIdParamsSchema,
  vendorStatusFilterSchema,
} from "./admin-vendors.schemas";
import { findVendorById } from "../vendors/vendor.repository";
import {
  applyVendorAction,
  InvalidVendorTaxIdError,
  removeVendor,
  updateVendorLegalIdentity,
  VendorActionNotAllowedError,
  VendorHasBusinessHistoryError,
  VendorNotFoundError,
  VendorProfileIncompleteError,
  VendorStatusChangedError,
} from "./admin-vendors.service";

const adminVendorsRoutes: FastifyPluginAsync = async (app) => {
  app.get("/admin/vendors", { preHandler: app.requireAdmin }, async (request, reply) => {
    const { status, vendorType } = vendorStatusFilterSchema.parse(request.query);
    const [vendorsList, counts, typeCounts] = await Promise.all([
      listVendorsByStatus(status, vendorType),
      countVendorsByStatus(),
      countVendorsByType(),
    ]);
    return reply.send({ vendors: vendorsList, counts, typeCounts });
  });

  app.patch("/admin/vendors/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = vendorIdParamsSchema.parse(request.params);
    const { action } = updateVendorStatusSchema.parse(request.body);
    try {
      const updated = await applyVendorAction(id, action);
      recordAdminAction(request.session.adminId!, action, "vendor", id, `"${updated.storeName}" mağazasına "${action}" uygulandı`).catch(() => {});
      return reply.send(updated);
    } catch (err) {
      if (err instanceof VendorNotFoundError) {
        return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
      }
      if (err instanceof VendorProfileIncompleteError) {
        return reply
          .status(400)
          .send({ error: { message: "Satıcı vergi/TCKN no, telefon, adres ve e-posta doğrulamasını tamamlamadan aktif edilemez" } });
      }
      if (err instanceof VendorStatusChangedError) {
        return reply.status(409).send({ error: { message: "Bu satıcı başvurusu başka bir yönetici tarafından zaten işlenmiş" } });
      }
      // bkz. mağaza denetimi VB-15.
      if (err instanceof VendorActionNotAllowedError) {
        return reply.status(409).send({ error: { message: err.message } });
      }
      throw err;
    }
  });

  app.patch("/admin/vendors/:id/commission", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = vendorIdParamsSchema.parse(request.params);
    const { commissionRate } = updateVendorCommissionSchema.parse(request.body);
    const before = await findVendorById(id);
    if (!before) return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
    const updated = await updateVendorCommission(id, commissionRate);
    if (!updated) return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
    // bkz. mağaza denetimi VB-15: komisyon oranı teslimatta okunduğundan
    // (bekleyen tüm kalemleri yeniden fiyatlar) değişiklik denetim kaydına yazılır.
    const describeRate = (rate: string | null) => (rate === null ? "varsayılan" : `%${rate}`);
    recordAdminAction(
      request.session.adminId!,
      "commission",
      "vendor",
      id,
      `"${before.storeName}" mağazasının komisyon oranı ${describeRate(before.commissionRate)} -> ${describeRate(updated.commissionRate)} olarak değiştirildi`,
    ).catch(() => {});
    return reply.send(updated);
  });

  // bkz. mağaza denetimi VB-6: onaylı satıcının yasal kimlik alanları
  // (ad soyad / ticari ad, vergi-TC no, yasal adres) yalnız buradan değişir.
  app.patch("/admin/vendors/:id/legal-identity", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = vendorIdParamsSchema.parse(request.params);
    const input = updateVendorLegalIdentitySchema.parse(request.body);
    try {
      const { before, updated, changedFields } = await updateVendorLegalIdentity(id, input);
      if (changedFields.length > 0) {
        // Değerler (TCKN, ev adresi) denetim özetine yazılmaz; yalnız alan adları.
        await recordAdminAction(
          request.session.adminId!,
          "legal_identity",
          "vendor",
          id,
          `"${before.storeName}" mağazasının yasal kimlik bilgileri güncellendi: ${changedFields.join(", ")}`,
        );
      }
      return reply.send({
        id,
        storeName: updated.storeName,
        fullName: updated.fullName,
        taxId: updated.taxId,
        taxOffice: updated.taxOffice,
        legalAddress: updated.legalAddress,
        legalCity: updated.legalCity,
        legalDistrict: updated.legalDistrict,
        changedFields,
      });
    } catch (err) {
      if (err instanceof VendorNotFoundError) {
        return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
      }
      if (err instanceof InvalidVendorTaxIdError) {
        return reply.status(400).send({ error: { message: "Geçerli bir TC Kimlik No giriniz (bireysel satıcılar için 11 hane)" } });
      }
      throw err;
    }
  });

  app.delete("/admin/vendors/:id", { preHandler: [app.requireAdmin, app.csrfProtection] }, async (request, reply) => {
    const { id } = vendorIdParamsSchema.parse(request.params);
    try {
      const mediaUrls = await removeVendor(id);
      recordAdminAction(request.session.adminId!, "delete", "vendor", id, `#${id} numaralı satıcı kalıcı olarak silindi`).catch(() => {});
      for (const url of mediaUrls) deleteObject(url).catch(() => {});
      return reply.send({ ok: true });
    } catch (err) {
      if (err instanceof VendorHasBusinessHistoryError) {
        return reply.status(409).send({ error: { message: "Bu satıcının ürün, sipariş veya ödeme geçmişi var; kayıtları korumak için kalıcı silme yerine hesabı kapatın ya da askıya alın." } });
      }
      if (err instanceof VendorNotFoundError) {
        return reply.status(404).send({ error: { message: "Satıcı bulunamadı" } });
      }
      throw err;
    }
  });
};

export default adminVendorsRoutes;
