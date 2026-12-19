import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../../db/client";
import { toKurus } from "../accounting/accounting-money";
import { refundPayment, verifyRefundSignature } from "./iyzico.client";

// The original accounting event is the only durable owner of a compensation.
// Never reclaim a dispatched request after a crash or an ambiguous reply.
export async function compensateStockConflict(ip: string, send = refundPayment, orderId?: number) {
  const ref = randomUUID();
  const { rows: [job] } = await db.execute<{
    id: string; order_id: string; attempts: number; payment_id: string; total: string;
  }>(sql`
    WITH candidate AS (
      SELECT a.id, o.payment_transaction_id AS payment_id, o.total
      FROM accounting_outbox a JOIN orders o ON o.id=a.order_id
      WHERE a.event_type='payment.orphaned' AND a.status='needs_review'
        AND a.payload->>'reason'='stock_conflict' AND a.payload->>'verified'='true'
        AND a.payload->>'paymentId'=o.payment_transaction_id
        AND a.payload->>'currency'='TRY' AND o.total>0
        AND (a.payload->>'paidPrice')::numeric=o.total
        AND o.status='cancelled' AND o.payment_status='failed' AND o.deduct_stock_on_payment
        AND a.reviewed_at IS NULL AND a.claim_token IS NULL AND a.attempts<3
        AND a.next_attempt_at<=now()
        AND NOT EXISTS(SELECT 1 FROM shipments s WHERE s.order_id=o.id)
        ${orderId ? sql`AND o.id=${orderId}` : sql``}
      ORDER BY a.id LIMIT 1 FOR UPDATE OF a,o SKIP LOCKED
    )
    UPDATE accounting_outbox a SET claim_token=${ref}, attempts=a.attempts+1,
      last_error='Stok iadesi başlatıldı. Sonuç gelmeden elle iade yapmayın.',updated_at=now()
    FROM candidate c WHERE c.id=a.id
    RETURNING a.id,a.order_id,a.attempts,c.payment_id,c.total`);
  if (!job) return "idle";
  let state: "confirmed"|"retry"|"review" = "review";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      send({ paymentId: job.payment_id, price: job.total, ip, conversationId: ref }),
      new Promise<never>((_, reject) => { timer=setTimeout(()=>reject(new Error("timeout")), 15000); }),
    ]);
    if (result.conversationId === ref && result.paymentId === job.payment_id &&
        result.currency === "TRY" && toKurus(String(result.price)) === toKurus(job.total) &&
        verifyRefundSignature(result)) {
      if (result.status === "success") state = "confirmed";
      else if (result.status === "failure" && result.retryable === true && job.attempts < 3) state = "retry";
    }
  } catch {
    // A timeout is not proof of rejection.
  } finally { clearTimeout(timer); }
  await db.transaction(async tx => {
    const done = state === "confirmed";
    const message = done ? "Stok çakışması nedeniyle tam iade doğrulandı." :
      state === "retry" ? "Stok iadesi reddedildi. Tekrar denenecek." :
        "Stok iadesi doğrulanamadı. Tekrar göndermeden önce sağlayıcıyla mutabakat yapın.";
    const saved = await tx.execute(sql`
      UPDATE accounting_outbox SET status=${done?"done":"needs_review"},
        claim_token=${state === "retry" || done ? null : ref}, last_error=${message},
        next_attempt_at=now()+interval '5 minutes'*attempts,
        processed_at=${done ? sql`now()` : sql`NULL`},updated_at=now(),
        payload=payload || jsonb_build_object('refundStatus',${state}::text,'refundReference',${ref}::text)
      WHERE id=${job.id} AND claim_token=${ref} AND status='needs_review' RETURNING id`);
    if (!saved.rows.length) throw new Error("İade kaydı değişti, mutabakat gerekli.");
    if (done) {
      const updated = await tx.execute(sql`UPDATE orders SET payment_status='refunded'
        WHERE id=${job.order_id} AND payment_status='failed' AND payment_transaction_id=${job.payment_id} RETURNING id`);
      if (!updated.rows.length) throw new Error("Sipariş değişti, mutabakat gerekli.");
    }
  });
  return state;
}
