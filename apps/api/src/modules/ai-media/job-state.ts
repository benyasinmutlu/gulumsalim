import type { AI_GENERATION_JOB_STATUSES } from "../../db/schema/ai";
import type { FalQueueStatus } from "./fal-client";

// Yapay zekâ üretim işinin durum makinesi (SAF).
//
//   pending ──submit──▶ submitted ──IN_PROGRESS──▶ running
//      │                   │  └──────COMPLETED──────┐   │
//      ▼                   ▼                        ▼   ▼
//    failed ◀──hata/zaman aşımı──────────────── succeeded (ÜCRETLENİR)
//
// Ücret yalnız succeeded'a geçişte yazılır (DB CHECK: status='succeeded'
// <=> charge_try dolu). failed/cancelled ücretsizdir.

export type AiJobStatus = (typeof AI_GENERATION_JOB_STATUSES)[number];

export const IN_FLIGHT_STATUSES = ["pending", "submitted", "running"] as const satisfies readonly AiJobStatus[];

const ALLOWED: Record<AiJobStatus, readonly AiJobStatus[]> = {
  pending: ["submitted", "failed", "cancelled"],
  submitted: ["running", "succeeded", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: AiJobStatus, to: AiJobStatus): boolean {
  return ALLOWED[from].includes(to);
}

export function isInFlight(status: string): boolean {
  return (IN_FLIGHT_STATUSES as readonly string[]).includes(status);
}

// fal kuyruğunda bekleme + üretim bu süreyi aşarsa iş ücretsiz düşürülür.
export const AI_JOB_TIMEOUT_MS = 30 * 60 * 1000;
// Art arda geçici hata (durum/sonuç/indirme) sınırı; başarılı bir durum
// yanıtı sayacı sıfırlar (poll_attempts = art arda hata sayısı).
export const AI_JOB_MAX_RETRYABLE_FAILURES = 6;

export function nextPollDelayMs(attempt: number): number {
  return Math.min(60_000, Math.round(10_000 * 1.5 ** Math.max(0, attempt)));
}

// Normal yoklama aralığı: ilk 2 dakika 10 sn, sonra 30 sn.
export function statusPollDelayMs(elapsedMs: number): number {
  return elapsedMs < 2 * 60 * 1000 ? 10_000 : 30_000;
}

export type PollDecision =
  | { action: "wait"; status: "submitted" | "running"; nextPollAt: Date }
  | { action: "retry"; nextPollAt: Date }
  | { action: "finalize" }
  | { action: "fail"; reason: string };

export function decideAfterStatus(input: {
  falStatus: FalQueueStatus;
  submittedAt: Date;
  now: Date;
}): PollDecision {
  if (input.falStatus === "COMPLETED") return { action: "finalize" };
  if (input.now.getTime() - input.submittedAt.getTime() > AI_JOB_TIMEOUT_MS) {
    return { action: "fail", reason: "Üretim zaman aşımına uğradı" };
  }
  return {
    action: "wait",
    status: input.falStatus === "IN_PROGRESS" ? "running" : "submitted",
    nextPollAt: new Date(input.now.getTime() + statusPollDelayMs(input.now.getTime() - input.submittedAt.getTime())),
  };
}

// fal/indirme hatası sonrası karar: kalıcı hata ya da çok fazla geçici
// hata ya da zaman aşımı -> failed (ücretsiz); aksi halde geri çekilerek tekrar.
export function decideAfterError(input: {
  retryable: boolean;
  submittedAt: Date;
  now: Date;
  pollAttempts: number;
  message: string;
}): PollDecision {
  if (!input.retryable) return { action: "fail", reason: input.message };
  if (input.pollAttempts + 1 >= AI_JOB_MAX_RETRYABLE_FAILURES) return { action: "fail", reason: `${input.message} (tekrar sınırı)` };
  if (input.now.getTime() - input.submittedAt.getTime() > AI_JOB_TIMEOUT_MS) {
    return { action: "fail", reason: "Üretim zaman aşımına uğradı" };
  }
  return { action: "retry", nextPollAt: new Date(input.now.getTime() + nextPollDelayMs(input.pollAttempts + 1)) };
}
