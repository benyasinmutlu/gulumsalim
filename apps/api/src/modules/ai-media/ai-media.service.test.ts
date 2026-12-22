import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config/env", () => ({
  env: {
    FAL_KEY: "test-fal-key-1234567890",
    FAL_MAGI_ENDPOINT: "fal-ai/magi-2/image-to-video",
    FAL_MAGI_PRICE_USD_PER_SECOND: 0.1,
    FAL_MAGI_DURATION_SECONDS: 5,
    FAL_MAGI_EXTRA_INPUT: '{"resolution":"720p","prompt":"override-attempt"}',
    FX_USD_TRY_FALLBACK: 100,
    AI_CHARGE_MARKUP: 1.5,
    AI_VENDOR_MONTHLY_CAP_TRY: 300,
    AI_VENDOR_MAX_ACTIVE_JOBS: 2,
    AI_PLATFORM_DAILY_JOB_CAP: 100,
    SITE_URL: "https://gulumsalim.com",
  },
}));
vi.mock("../../db/client", () => ({ db: { transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({})) } }));
vi.mock("../../lib/storage", () => ({ deleteObject: vi.fn(async () => undefined) }));
vi.mock("../../lib/video-upload", () => ({
  isSupportedVideoContent: vi.fn(() => true),
  saveVideo: vi.fn(async () => "/uploads/videos/7/ai/out.mp4"),
}));
vi.mock("../accounting/accounting-outbox.repository", () => ({ enqueueAccountingEventTx: vi.fn(async () => true) }));
vi.mock("../vendors/vendor-adjustments", () => ({ recordVendorAdjustmentTx: vi.fn(async () => undefined) }));
vi.mock("./ai-media.repository", () => ({
  attachJobVideoTx: vi.fn(),
  countActiveJobsTx: vi.fn(async () => 0),
  failStalePendingJobs: vi.fn(async () => 0),
  findVendorJob: vi.fn(),
  findVendorProductImage: vi.fn(async () => ({ productId: 5, productName: "Şal", productStatus: "active", imageUrl: "/uploads/products/7/a.webp", isDefectPhoto: false })),
  findVendorStatus: vi.fn(async () => "active"),
  insertJobTx: vi.fn(async (_tx: unknown, values: Record<string, unknown>) => ({ id: 11, pollAttempts: 0, ...values })),
  isAiJobOutput: vi.fn(async () => false),
  listDueJobs: vi.fn(async () => []),
  lockJobForFinalizeTx: vi.fn(),
  lockVendorAiJobsTx: vi.fn(async () => undefined),
  markJobFailed: vi.fn(async () => null),
  markJobSubmitted: vi.fn(async (id: number, values: Record<string, unknown>) => ({ id, status: "submitted", ...values })),
  markJobSucceededTx: vi.fn(),
  sumCommittedChargesTx: vi.fn(async () => "0"),
  updateJobPolling: vi.fn(async () => undefined),
}));

import * as repo from "./ai-media.repository";
import { enqueueAccountingEventTx } from "../accounting/accounting-outbox.repository";
import { recordVendorAdjustmentTx } from "../vendors/vendor-adjustments";
import { deleteObject } from "../../lib/storage";
import type { FalClient } from "./fal-client";
import { FalError } from "./fal-client";
import {
  AiAcknowledgementRequiredError,
  AiMonthlyCapError,
  AiPromptRejectedError,
  AiProviderError,
  AiTooManyActiveJobsError,
  attachJobVideo,
  parseExtraInput,
  processJob,
  startProductVideoJob,
} from "./ai-media.service";

const now = new Date("2026-11-30T10:00:00Z");

function redisStub() {
  const counters = new Map<string, number>();
  return {
    get: vi.fn(async () => null),
    set: vi.fn(async () => "OK"),
    eval: vi.fn(async (_script: string, _n: number, key: string | number) => {
      const next = (counters.get(String(key)) ?? 0) + 1;
      counters.set(String(key), next);
      return next;
    }),
  };
}

function falStub(overrides: Partial<FalClient> = {}): FalClient {
  return {
    submit: vi.fn(async () => ({
      requestId: "req-1",
      statusUrl: "https://queue.fal.run/fal-ai/magi-2/requests/req-1/status",
      responseUrl: "https://queue.fal.run/fal-ai/magi-2/requests/req-1",
    })),
    status: vi.fn(async () => "IN_QUEUE" as const),
    result: vi.fn(async () => ({ video: { url: "https://v3.fal.media/files/out.mp4" } })),
    downloadVideo: vi.fn(async () => Buffer.from("mp4")),
    ...overrides,
  };
}

const deps = (fal: FalClient) => ({ redis: redisStub(), falClient: fal, now: () => now, fetchImpl: (async () => { throw new Error("offline"); }) as never });

const baseJob = {
  id: 11,
  vendorId: 7,
  productId: 5,
  kind: "product_video",
  model: "fal-ai/magi-2/image-to-video",
  status: "submitted",
  falRequestId: "req-1",
  statusUrl: "https://queue.fal.run/fal-ai/magi-2/requests/req-1/status",
  responseUrl: "https://queue.fal.run/fal-ai/magi-2/requests/req-1",
  sourceImageUrl: "/uploads/products/7/a.webp",
  prompt: null,
  inputSummary: null,
  outputUrl: null,
  durationSeconds: 5,
  priceUsdPerSecond: "0.100000",
  costUsd: "0.500000",
  fxRate: "100.0000",
  fxSource: "fallback",
  costTry: "50.00",
  markup: "1.5000",
  estimatedChargeTry: "75.00",
  chargeTry: null,
  pollAttempts: 0,
  nextPollAt: now,
  error: null,
  createdAt: new Date(now.getTime() - 60_000),
  submittedAt: new Date(now.getTime() - 60_000),
  completedAt: null,
  attachedAt: null,
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe("startProductVideoJob", () => {
  it("prices with the 1.5 markup, records a pending job and submits the vendor's own image", async () => {
    const fal = falStub();
    const job = await startProductVideoJob(deps(fal), { vendorId: 7, productId: 5, imageId: 3, prompt: "yavaş dönüş", acknowledged: true });
    expect(job.status).toBe("submitted");
    const inserted = vi.mocked(repo.insertJobTx).mock.calls[0]![1];
    expect(inserted).toMatchObject({ costTry: "50.00", estimatedChargeTry: "75.00", fxSource: "fallback", status: "pending" });
    const [endpoint, input] = vi.mocked(fal.submit).mock.calls[0]!;
    expect(endpoint).toBe("fal-ai/magi-2/image-to-video");
    expect(input).toMatchObject({ resolution: "720p", image_url: "https://gulumsalim.com/uploads/products/7/a.webp" });
    expect(String(input.prompt)).toMatch(/^Product showcase video/);
    expect(String(input.prompt)).not.toContain("override-attempt");
  });

  it("requires the acknowledgement and a clean prompt", async () => {
    await expect(startProductVideoJob(deps(falStub()), { vendorId: 7, productId: 5, imageId: 3, acknowledged: false })).rejects.toBeInstanceOf(AiAcknowledgementRequiredError);
    await expect(startProductVideoJob(deps(falStub()), { vendorId: 7, productId: 5, imageId: 3, prompt: "çıplak", acknowledged: true })).rejects.toBeInstanceOf(AiPromptRejectedError);
    expect(repo.insertJobTx).not.toHaveBeenCalled();
  });

  it("enforces the monthly cap counting pending + charged jobs", async () => {
    vi.mocked(repo.sumCommittedChargesTx).mockResolvedValueOnce("250.00");
    await expect(startProductVideoJob(deps(falStub()), { vendorId: 7, productId: 5, imageId: 3, acknowledged: true })).rejects.toBeInstanceOf(AiMonthlyCapError);
    expect(repo.insertJobTx).not.toHaveBeenCalled();
  });

  it("limits concurrent jobs per vendor", async () => {
    vi.mocked(repo.countActiveJobsTx).mockResolvedValueOnce(2);
    await expect(startProductVideoJob(deps(falStub()), { vendorId: 7, productId: 5, imageId: 3, acknowledged: true })).rejects.toBeInstanceOf(AiTooManyActiveJobsError);
  });

  it("fails the job without a charge when fal rejects the submit", async () => {
    const fal = falStub({ submit: vi.fn(async () => { throw new FalError("fal girdiyi reddetti", false, 422); }) });
    await expect(startProductVideoJob(deps(fal), { vendorId: 7, productId: 5, imageId: 3, acknowledged: true })).rejects.toBeInstanceOf(AiProviderError);
    expect(repo.markJobFailed).toHaveBeenCalledWith(11, "fal girdiyi reddetti");
    expect(recordVendorAdjustmentTx).not.toHaveBeenCalled();
  });
});

describe("processJob", () => {
  it("on COMPLETED stores the video and charges exactly the quoted amount in one transaction", async () => {
    vi.mocked(repo.lockJobForFinalizeTx).mockResolvedValueOnce(baseJob as never);
    vi.mocked(repo.markJobSucceededTx).mockResolvedValueOnce({ ...baseJob, status: "succeeded", chargeTry: "75.00" } as never);
    const fal = falStub({ status: vi.fn(async () => "COMPLETED" as const) });
    await expect(processJob(deps(fal), baseJob as never)).resolves.toBe("succeeded");
    expect(repo.markJobSucceededTx).toHaveBeenCalledWith(expect.anything(), 11, expect.objectContaining({ chargeTry: "75.00", outputUrl: "/uploads/videos/7/ai/out.mp4" }));
    expect(recordVendorAdjustmentTx).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ vendorId: 7, kind: "ai_usage", amount: "75.00", refType: "ai_generation_job", refId: "11" }));
    expect(vi.mocked(enqueueAccountingEventTx).mock.calls[0]![1]).toMatchObject({ eventType: "ai_usage.charged", idempotencyKey: "ai_usage.charged:11" });
  });

  it("does not double-charge when another worker already finalized it", async () => {
    vi.mocked(repo.lockJobForFinalizeTx).mockResolvedValueOnce({ ...baseJob, status: "succeeded", chargeTry: "75.00" } as never);
    const fal = falStub({ status: vi.fn(async () => "COMPLETED" as const) });
    await expect(processJob(deps(fal), baseJob as never)).resolves.toBe("skipped");
    expect(recordVendorAdjustmentTx).not.toHaveBeenCalled();
    expect(deleteObject).toHaveBeenCalledWith("/uploads/videos/7/ai/out.mp4");
  });

  it("keeps running jobs running while fal works", async () => {
    const fal = falStub({ status: vi.fn(async () => "IN_QUEUE" as const) });
    await processJob(deps(fal), { ...baseJob, status: "running" } as never);
    expect(repo.updateJobPolling).toHaveBeenCalledWith(11, expect.objectContaining({ status: "running", pollAttempts: 0 }));
  });

  it("retries transient errors and fails permanent ones without a charge", async () => {
    await processJob(deps(falStub({ status: vi.fn(async () => { throw new FalError("fal geçici hata 503", true, 503); }) })), baseJob as never);
    expect(repo.updateJobPolling).toHaveBeenCalledWith(11, expect.objectContaining({ pollAttempts: 1 }));

    const fal = falStub({ status: vi.fn(async () => "COMPLETED" as const), result: vi.fn(async () => ({ images: [] })) });
    await expect(processJob(deps(fal), baseJob as never)).resolves.toBe("failed");
    expect(repo.markJobFailed).toHaveBeenCalledWith(11, "fal çıktısında video yok");
    expect(recordVendorAdjustmentTx).not.toHaveBeenCalled();
  });
});

describe("attachJobVideo", () => {
  it("attaches only succeeded jobs and keeps earlier AI outputs", async () => {
    vi.mocked(repo.findVendorJob).mockResolvedValueOnce({ ...baseJob, status: "running" } as never);
    await expect(attachJobVideo(7, 11)).rejects.toThrow("Video henüz hazır değil");

    vi.mocked(repo.findVendorJob).mockResolvedValueOnce({ ...baseJob, status: "succeeded", chargeTry: "75.00", outputUrl: "/uploads/videos/7/ai/new.mp4" } as never);
    vi.mocked(repo.attachJobVideoTx).mockResolvedValueOnce({ previousVideoUrl: "/uploads/videos/7/ai/old.mp4", reReviewStatus: null });
    vi.mocked(repo.isAiJobOutput).mockResolvedValueOnce(true);
    await expect(attachJobVideo(7, 11)).resolves.toEqual({
      productId: 5, videoUrl: "/uploads/videos/7/ai/new.mp4", videoAiGenerated: true, reReviewRequired: false,
    });
    expect(deleteObject).not.toHaveBeenCalled();
  });

  // bkz. satıcı paneli denetimi M7: bireysel satıcının onaylı ürününe AI
  // videosu eklemek de yeniden incelemeye düşürür ve panel bunu bildirir.
  it("reports the individual-seller re-review decided in the attach transaction", async () => {
    vi.mocked(repo.findVendorJob).mockResolvedValueOnce({ ...baseJob, status: "succeeded", chargeTry: "75.00", outputUrl: "/uploads/videos/7/ai/new.mp4" } as never);
    vi.mocked(repo.attachJobVideoTx).mockResolvedValueOnce({ previousVideoUrl: null, reReviewStatus: "pending" });
    await expect(attachJobVideo(7, 11)).resolves.toMatchObject({
      productId: 5, videoAiGenerated: true, reReviewRequired: true, reReviewStatus: "pending",
    });
  });
});

describe("parseExtraInput", () => {
  it("cannot override prompt or image_url and ignores bad JSON", () => {
    expect(parseExtraInput('{"resolution":"720p","image_url":"x","prompt":"y"}')).toEqual({ resolution: "720p" });
    expect(parseExtraInput("not json")).toEqual({});
    expect(parseExtraInput("[1,2]")).toEqual({});
  });
});
