import { beforeEach, describe, expect, it, vi } from "vitest";

// Her zincir çağrısını (select().from().innerJoin().where().orderBy()...)
// kabul eden ve await edilince state.rows dönen sahte sorgu oluşturucu.
const database = vi.hoisted(() => {
  const state = { rows: [] as unknown[] };
  const chain: unknown = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === "then") return (resolve: (value: unknown) => void) => resolve(state.rows);
      return () => chain;
    },
    apply() {
      return chain;
    },
  });
  return { state, db: { select: () => chain } };
});

vi.mock("../../db/client", () => ({ db: database.db }));
vi.mock("../notifications/notifications.repository", () => ({ createNotification: vi.fn() }));

import { listAnsweredQuestions } from "../questions/questions.repository";
import { listApprovedReviews } from "./reviews.repository";

// bkz. mağaza denetimi VB-11: ürün değerlendirmeleri ve soruları herkese açık
// listede müşterinin tam adını göstermemeli.
describe("public product review / question names", () => {
  beforeEach(() => {
    database.state.rows = [];
  });

  it("masks reviewer names on approved product reviews", async () => {
    database.state.rows = [
      { id: 1, rating: 5, comment: "Harika", createdAt: new Date(), customerName: "Ayşe Nur Yılmaz", vendorReply: null },
      { id: 2, rating: 4, comment: null, createdAt: new Date(), customerName: "Cem", vendorReply: null },
    ];
    const rows = await listApprovedReviews(10);
    expect(rows.map((r) => r.customerName)).toEqual(["Ayşe Y.", "Cem"]);
  });

  it("masks asker names on answered product questions", async () => {
    database.state.rows = [
      { id: 3, question: "Beden?", answer: "M", createdAt: new Date(), customerName: "İpek Şahin", helpfulCount: 0 },
    ];
    const rows = await listAnsweredQuestions(10);
    expect(rows).toEqual([expect.objectContaining({ customerName: "İpek Ş.", hasVoted: false })]);
  });
});
