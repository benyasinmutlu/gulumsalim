// Satıcı yapay zekâ video üretimi (bkz. apps/api/src/modules/ai-media).

export type AiJobStatus = "pending" | "submitted" | "running" | "succeeded" | "failed" | "cancelled";

export interface VendorAiOverview {
  enabled: boolean;
  model: string;
  durationSeconds: number;
  monthlyCapTry: string;
  monthCommittedTry: string;
  remainingTry: string;
  estimatedChargeTry: string | null;
  priceMessage: string | null;
}

export interface VendorAiJob {
  id: number;
  productId: number | null;
  status: AiJobStatus;
  prompt: string | null;
  sourceImageUrl: string;
  outputUrl: string | null;
  estimatedChargeTry: string;
  chargeTry: string | null;
  error: string | null;
  createdAt: string;
  completedAt: string | null;
  attachedAt: string | null;
}

export interface AdminAiJob extends VendorAiJob {
  vendorId: number;
  storeName: string;
  model: string;
  costUsd: string;
  fxRate: string;
  fxSource: string;
  costTry: string;
  markup: string;
  falRequestId: string | null;
}

export interface AdminAiVendorSummary {
  vendorId: number;
  storeName: string;
  succeeded: number;
  failed: number;
  costTry: string;
  chargeTry: string;
}

export const AI_JOB_STATUS_LABEL: Record<AiJobStatus, string> = {
  pending: "Gönderiliyor",
  submitted: "Sırada",
  running: "Üretiliyor",
  succeeded: "Hazır",
  failed: "Başarısız (ücretsiz)",
  cancelled: "İptal (ücretsiz)",
};

export const AI_GENERATED_LABEL = "Yapay zekâ ile üretildi";
