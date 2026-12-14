import fp from "fastify-plugin";
import { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { findVendorAccessStatus } from "../modules/vendors/vendor.repository";
import { isSuspendedVendorRequestAllowed, isVendorSessionAllowed, SUSPENDED_VENDOR_READONLY_MESSAGE } from "./vendor-access";

declare module "fastify" {
  interface FastifyInstance {
    requireCustomer: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireVendor: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
    requireAdmin: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    // requireVendor'ın okuduğu hesap durumu (bkz. VU-16 askı modu).
    vendorAccessStatus?: string;
  }
}

const authGuardPlugin: FastifyPluginAsync = async (app) => {
  app.decorate("requireCustomer", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.session.customerId) {
      return reply.status(401).send({ error: { message: "Giriş yapmanız gerekiyor" } });
    }
  });

  app.decorate("requireVendor", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.session.vendorId) {
      return reply.status(401).send({ error: { message: "Satıcı girişi yapmanız gerekiyor" } });
    }

    const status = await findVendorAccessStatus(request.session.vendorId);
    if (!isVendorSessionAllowed(status)) {
      delete request.session.vendorId;
      return reply.status(403).send({ error: { message: "Satıcı hesabınızın erişimi kapatılmış" } });
    }
    request.vendorAccessStatus = status ?? undefined;
    // bkz. mağaza denetimi VU-16: askıdaki satıcı yalnız okuyabilir ve ödenmiş
    // siparişlerin teslimatını sürdürebilir.
    if (status === "suspended" && !isSuspendedVendorRequestAllowed(request.method, request.routeOptions.url)) {
      return reply.status(403).send({ error: { code: "vendor_suspended_readonly", message: SUSPENDED_VENDOR_READONLY_MESSAGE } });
    }
  });

  app.decorate("requireAdmin", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.session.adminId || request.session.adminMfaVerified !== true) {
      return reply.status(401).send({ error: { message: "Admin girişi yapmanız gerekiyor" } });
    }
  });
};

export default fp(authGuardPlugin, { name: "auth-guard", dependencies: ["session"] });
