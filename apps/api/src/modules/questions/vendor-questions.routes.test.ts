import Fastify, { type FastifyInstance } from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";

const repo = vi.hoisted(() => ({
  answerQuestion: vi.fn(),
  findQuestionOwnedByVendor: vi.fn(),
  listVendorQuestions: vi.fn(),
  notifyCustomerQuestionAnswered: vi.fn(),
}));

vi.mock("./questions.repository", () => repo);

import vendorQuestionsRoutes from "./vendor-questions.routes";

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify();
  app.decorate("requireVendor", async () => undefined);
  app.decorate("csrfProtection", async () => undefined);
  app.addHook("onRequest", (request, _reply, done) => {
    (request as unknown as { session: { vendorId: number } }).session = { vendorId: 7 };
    done();
  });
  await app.register(vendorQuestionsRoutes);
  await app.ready();
  return app;
}

const question = { id: 5, customerId: 42, productName: "İpek Şal" };

describe("PATCH /vendor/questions/:id", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.answerQuestion.mockResolvedValue({ id: 5 });
    repo.notifyCustomerQuestionAnswered.mockResolvedValue(undefined);
  });

  it("notifies the customer on the first answer", async () => {
    repo.findQuestionOwnedByVendor.mockResolvedValue({ ...question, answer: null });
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/questions/5", payload: { answer: "Evet, %100 ipek." } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, edited: false });
    expect(repo.notifyCustomerQuestionAnswered).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("lets the seller edit an existing answer without notifying again", async () => {
    repo.findQuestionOwnedByVendor.mockResolvedValue({ ...question, answer: "Eski cevap" });
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/questions/5", payload: { answer: "Düzeltilmiş cevap" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ ok: true, edited: true });
    expect(repo.answerQuestion).toHaveBeenCalledWith(5, "Düzeltilmiş cevap");
    expect(repo.notifyCustomerQuestionAnswered).not.toHaveBeenCalled();
    await app.close();
  });

  it("applies the contact-info filter to edits too", async () => {
    repo.findQuestionOwnedByVendor.mockResolvedValue({ ...question, answer: "Eski cevap" });
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/questions/5", payload: { answer: "Bana 0555 111 22 33 numarasından ulaşın" } });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(repo.answerQuestion).not.toHaveBeenCalled();
    await app.close();
  });

  it("keeps the answer when the notification fails", async () => {
    repo.findQuestionOwnedByVendor.mockResolvedValue({ ...question, answer: null });
    repo.notifyCustomerQuestionAnswered.mockRejectedValue(new Error("db down"));
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/questions/5", payload: { answer: "Evet." } });
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it("returns 404 for a question on another seller's product", async () => {
    repo.findQuestionOwnedByVendor.mockResolvedValue(null);
    const app = await buildApp();
    const response = await app.inject({ method: "PATCH", url: "/vendor/questions/5", payload: { answer: "Evet." } });
    expect(response.statusCode).toBe(404);
    expect(repo.answerQuestion).not.toHaveBeenCalled();
    await app.close();
  });
});
