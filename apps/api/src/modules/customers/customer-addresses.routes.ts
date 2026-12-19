import { eq, and, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { billingProfiles } from "../../db/schema/index";
import { billingSchema } from "../orders/checkout.schemas";
import { FastifyPluginAsync } from "fastify";
import { createAddress, CustomerRecordLimitError, deleteAddress, listAddressesByCustomer, updateAddress, upsertBillingProfile } from "./customer-addresses.repository";
import { addressBodySchema, addressIdParamsSchema } from "./customer-addresses.schemas";

const customerAddressesRoutes: FastifyPluginAsync = async (app) => {
  // Public geographic directory. No session or address records are used.
  app.get("/address-streets", async (request,reply) => {
    const { neighborhood } = z.object({ neighborhood: z.coerce.number().int().positive().max(2147483647) }).strict().parse(request.query);
    const rows = await db.execute(sql`SELECT name FROM address_streets
      WHERE neighborhood_id = ${neighborhood} ORDER BY name LIMIT 1000`);
    return reply.header("Cache-Control","public, max-age=3600").send(rows.rows);
  });
  app.get("/billing-profiles", {preHandler:app.requireCustomer}, async (request, reply) => {
    const rows = await db.select().from(billingProfiles).where(eq(billingProfiles.customerId,request.session.customerId!));
    return reply.header("Cache-Control","private, no-store").send(rows);
  });
  app.post("/billing-profiles", {preHandler:[app.requireCustomer,app.csrfProtection]}, async (request,reply) => {
    const customerId = request.session.customerId!;
    const input = z.object({title:z.string().trim().min(1).max(42), details:billingSchema, isDefault:z.boolean()}).parse(request.body);
    try {
      const profile = await upsertBillingProfile(customerId, input);
      return reply.header("Cache-Control","private, no-store").send(profile);
    } catch (err) {
      if (err instanceof CustomerRecordLimitError) return reply.status(409).send({ error: { message: err.message } });
      throw err;
    }
  });
  app.delete("/billing-profiles/:id", {preHandler:[app.requireCustomer,app.csrfProtection]}, async (request, reply)=>{
    const {id}=addressIdParamsSchema.parse(request.params);
    await db.delete(billingProfiles).where(and(eq(billingProfiles.customerId,request.session.customerId!),eq(billingProfiles.id,id)));
    return reply.send({ok:true});
  });

  app.get("/addresses", { preHandler: app.requireCustomer }, async (request, reply) => {
    return reply.send(await listAddressesByCustomer(request.session.customerId!));
  });

  app.post("/addresses", { preHandler: [app.requireCustomer, app.csrfProtection] }, async (request, reply) => {
    const input = addressBodySchema.parse(request.body);
    try {
      return reply.status(201).send(await createAddress(request.session.customerId!, input));
    } catch (err) {
      if (err instanceof CustomerRecordLimitError) return reply.status(409).send({ error: { message: err.message } });
      throw err;
    }
  });

  app.patch("/addresses/:id", { preHandler: [app.requireCustomer, app.csrfProtection] }, async (request, reply) => {
    const { id } = addressIdParamsSchema.parse(request.params);
    const input = addressBodySchema.parse(request.body);
    const row = await updateAddress(request.session.customerId!, id, input);
    if (!row) return reply.status(404).send({ error: { message: "Adres bulunamadı" } });
    return reply.send(row);
  });

  app.delete("/addresses/:id", { preHandler: [app.requireCustomer, app.csrfProtection] }, async (request, reply) => {
    const { id } = addressIdParamsSchema.parse(request.params);
    const deleted = await deleteAddress(request.session.customerId!, id);
    if (!deleted) return reply.status(404).send({ error: { message: "Adres bulunamadı" } });
    return reply.send({ ok: true });
  });
};

export default customerAddressesRoutes;
