import { eq, and } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { billingProfiles, customers } from "../../db/schema/index";
import { billingSchema } from "../orders/checkout.schemas";
import { FastifyPluginAsync } from "fastify";
import { createAddress, deleteAddress, listAddressesByCustomer, updateAddress } from "./customer-addresses.repository";
import { addressBodySchema, addressIdParamsSchema } from "./customer-addresses.schemas";

const customerAddressesRoutes: FastifyPluginAsync = async (app) => {
  app.get("/billing-profiles", {preHandler:app.requireCustomer}, async (request, reply) => {
    const rows = await db.select().from(billingProfiles).where(eq(billingProfiles.customerId,request.session.customerId!));
    return reply.header("Cache-Control","private, no-store").send(rows);
  });
  app.post("/billing-profiles", {preHandler:[app.requireCustomer,app.csrfProtection]}, async (request,reply) => {
    const customerId = request.session.customerId!;
    const input = z.object({title:z.string().trim().min(1).max(42), details:billingSchema, isDefault:z.boolean()}).parse(request.body);
    const profile = await db.transaction(async tx=>{
      await tx.select({id:customers.id}).from(customers).where(eq(customers.id,customerId)).for("update");
      if(input.isDefault) await tx.update(billingProfiles).set({isDefault:false}).where(eq(billingProfiles.customerId,customerId));
      const [row] = await tx.insert(billingProfiles).values({...input,customerId})
        .onConflictDoUpdate({target:[billingProfiles.customerId,billingProfiles.title],set:input}).returning();
      return row;
    });
    return reply.header("Cache-Control","private, no-store").send(profile);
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
    return reply.status(201).send(await createAddress(request.session.customerId!, input));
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
