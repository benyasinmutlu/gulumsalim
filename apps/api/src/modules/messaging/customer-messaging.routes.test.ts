import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  findVendorCustomerRelationship: vi.fn(),
  sendMessage: vi.fn(),
  notifyCustomerOfVendorMessage: vi.fn(),
  notifyVendorOfCustomerMessage: vi.fn(),
  hideConversationForVendor: vi.fn(),
  deleteConversation: vi.fn(),
}));

vi.mock("./customer-messaging.repository", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./customer-messaging.repository")>()),
  findVendorCustomerRelationship: repo.findVendorCustomerRelationship,
  sendMessage: repo.sendMessage,
  notifyCustomerOfVendorMessage: repo.notifyCustomerOfVendorMessage,
  notifyVendorOfCustomerMessage: repo.notifyVendorOfCustomerMessage,
  hideConversationForVendor: repo.hideConversationForVendor,
  deleteConversation: repo.deleteConversation,
  listThread: vi.fn().mockResolvedValue([]),
  markThreadRead: vi.fn(),
}));

import customerMessagingRoutes, { SUSPENDED_NEW_THREAD_MESSAGE } from "./customer-messaging.routes";

async function buildApp(options: { vendorAccessStatus?: string } = {}): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async (request: { vendorAccessStatus?: string }) => {
    request.vendorAccessStatus = options.vendorAccessStatus ?? "active";
  });
  app.decorate("requireCustomer", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number; customerId: number } }).session = { vendorId: 7, customerId: 42 };
    done();
  });
  await app.register(customerMessagingRoutes);
  await app.ready();
  return app;
}

const payload = { message: "Merhaba, siparişiniz yarın kargoda." };

// bkz. satıcı denetimi I6: satıcı herhangi bir müşteri id'sine yazabiliyordu.
describe("POST /vendor/customer-messages/:customerId relationship check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.sendMessage.mockResolvedValue({ id: 1 });
    repo.notifyCustomerOfVendorMessage.mockResolvedValue(undefined);
  });

  it("returns 404 without writing when there is no thread and no paid order", async () => {
    repo.findVendorCustomerRelationship.mockResolvedValue({ hasThread: false, hasPaidOrder: false });
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/customer-messages/99", payload });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Müşteri bulunamadı");
    expect(repo.sendMessage).not.toHaveBeenCalled();
    await app.close();
  });

  it("lets an active seller write to a customer who ordered from them", async () => {
    repo.findVendorCustomerRelationship.mockResolvedValue({ hasThread: false, hasPaidOrder: true });
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/customer-messages/99", payload });
    expect(response.statusCode).toBe(201);
    expect(repo.sendMessage).toHaveBeenCalledWith(7, 99, "vendor", payload.message);
    expect(repo.notifyCustomerOfVendorMessage).toHaveBeenCalledWith(7, 99, payload.message);
    await app.close();
  });

  // bkz. satıcı denetimi I5.
  it("lets a suspended seller reply to an existing thread but not open a new one", async () => {
    const app = await buildApp({ vendorAccessStatus: "suspended" });
    repo.findVendorCustomerRelationship.mockResolvedValue({ hasThread: true, hasPaidOrder: false });
    const reply = await app.inject({ method: "POST", url: "/vendor/customer-messages/99", payload });
    expect(reply.statusCode).toBe(201);

    repo.findVendorCustomerRelationship.mockResolvedValue({ hasThread: false, hasPaidOrder: true });
    const fresh = await app.inject({ method: "POST", url: "/vendor/customer-messages/98", payload });
    expect(fresh.statusCode).toBe(403);
    expect(fresh.json().error.message).toBe(SUSPENDED_NEW_THREAD_MESSAGE);
    expect(repo.sendMessage).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("does not fail the request when the customer notification cannot be written", async () => {
    repo.findVendorCustomerRelationship.mockResolvedValue({ hasThread: true, hasPaidOrder: false });
    repo.notifyCustomerOfVendorMessage.mockRejectedValue(new Error("db down"));
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/vendor/customer-messages/99", payload });
    expect(response.statusCode).toBe(201);
    await app.close();
  });
});

describe("customer-vendor conversation deletes", () => {
  beforeEach(() => vi.clearAllMocks());

  it("seller delete only hides the thread for the seller", async () => {
    const app = await buildApp();
    const response = await app.inject({ method: "DELETE", url: "/vendor/customer-messages/99" });
    expect(response.statusCode).toBe(200);
    expect(repo.hideConversationForVendor).toHaveBeenCalledWith(7, 99);
    expect(repo.deleteConversation).not.toHaveBeenCalled();
    await app.close();
  });

  it("customer message notifies the seller best-effort", async () => {
    repo.sendMessage.mockResolvedValue({ id: 2 });
    repo.notifyVendorOfCustomerMessage.mockRejectedValue(new Error("db down"));
    const app = await buildApp();
    const response = await app.inject({ method: "POST", url: "/my/vendor-messages/7", payload });
    expect(response.statusCode).toBe(201);
    expect(repo.notifyVendorOfCustomerMessage).toHaveBeenCalledWith(7, 42, payload.message);
    await app.close();
  });
});
