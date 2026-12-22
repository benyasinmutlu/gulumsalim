"use client";

import { useCallback, useEffect, useState } from "react";
import { ClientApiError, fetchJson, mutateJson } from "@/lib/client-api";
import { AI_JOB_STATUS_LABEL, type VendorAiJob, type VendorAiOverview } from "@/lib/ai-types";
import type { ProductReReviewFields, VendorProductImage } from "@/lib/types";

const IN_FLIGHT = new Set(["pending", "submitted", "running"]);
const PROMPT_MAX = 300;

// Kullandıkça öde yapay zekâ ürün videosu: satıcı kendi ürün görselinden
// kısa bir tanıtım videosu üretir. Fiyat her üretimden önce gösterilir;
// başarılı üretimin tutarı satıcının 15 günlük ödemesinden düşülür,
// başarısız üretim ücretsizdir. Video ürüne ancak satıcı "Ürüne Ekle"
// deyince bağlanır ve ürün sayfasında "Yapay zekâ ile üretildi" etiketi taşır.
export default function AiVideoPanel({
  productId,
  images,
  onAttached,
}: {
  productId: number;
  images: VendorProductImage[];
  // bkz. satıcı paneli denetimi M7: yanıt, bireysel satıcının onaylı ürünü
  // yeniden incelemeye düştüyse bunu da bildirir.
  onAttached: (result: { videoUrl: string } & ProductReReviewFields) => void;
}) {
  const [overview, setOverview] = useState<VendorAiOverview | null>(null);
  const [jobs, setJobs] = useState<VendorAiJob[]>([]);
  const [imageId, setImageId] = useState<number | null>(null);
  const [prompt, setPrompt] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [ov, list] = await Promise.all([
        fetchJson<VendorAiOverview>("/vendor/ai/video"),
        fetchJson<{ items: VendorAiJob[] }>(`/vendor/products/${productId}/ai-videos`),
      ]);
      setOverview(ov);
      setJobs(list.items);
    } catch {
      setOverview(null);
    }
  }, [productId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (imageId === null && images.length > 0) setImageId((images.find((img) => img.isPrimary) ?? images[0])!.id);
  }, [images, imageId]);

  const hasInFlight = jobs.some((job) => IN_FLIGHT.has(job.status));
  useEffect(() => {
    if (!hasInFlight) return;
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [hasInFlight, load]);

  if (!overview || !overview.enabled) return null;

  async function handleStart() {
    if (imageId === null) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await mutateJson<{ message: string }>(`/vendor/products/${productId}/ai-video`, "POST", {
        imageId,
        prompt: prompt.trim() || undefined,
        acknowledged: true,
      });
      setMessage({ kind: "ok", text: res.message });
      setPrompt("");
      await load();
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof ClientApiError ? err.message : "Üretim başlatılamadı" });
    } finally {
      setBusy(false);
    }
  }

  async function handleAttach(jobId: number) {
    if (!confirm("Bu video ürün videosu olarak eklensin mi? Ürün sayfasında \"Yapay zekâ ile üretildi\" etiketiyle gösterilir.")) return;
    setMessage(null);
    try {
      const res = await mutateJson<{ videoUrl: string } & ProductReReviewFields>(`/vendor/ai/jobs/${jobId}/attach`, "POST");
      onAttached(res);
      setMessage({ kind: "ok", text: res.reReviewRequired ? (res.reReviewMessage ?? "Video eklendi; ürün yeniden onaya gönderildi.") : "Video ürüne eklendi" });
      await load();
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof ClientApiError ? err.message : "Video eklenemedi" });
    }
  }

  return (
    <div style={{ marginTop: "1.25rem", paddingTop: "1rem", borderTop: "1px solid var(--bd, #eee)" }}>
      <h4 style={{ fontSize: "0.95rem", marginBottom: "0.4rem" }}>
        <i className="fas fa-magic" /> Yapay Zekâ ile Video Üret
      </h4>
      <p style={{ fontSize: "0.8rem", color: "var(--tx3)", marginBottom: "0.6rem" }}>
        Ürün görselinizden yaklaşık {overview.durationSeconds} saniyelik bir tanıtım videosu üretilir. Kullandıkça ödersiniz:
        başarılı üretimin tutarı 15 günlük ödemenizden düşülür, başarısız üretim ücretsizdir. Bu ay: {overview.monthCommittedTry} TL /
        sınır {overview.monthlyCapTry} TL.
      </p>

      {images.length === 0 ? (
        <p style={{ fontSize: "0.85rem" }}>Önce ürüne en az bir görsel ekleyin.</p>
      ) : (
        <>
          <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", marginBottom: "0.6rem" }}>
            {images.map((img) => (
              <button
                key={img.id}
                type="button"
                onClick={() => setImageId(img.id)}
                aria-pressed={imageId === img.id}
                aria-label={`Görsel ${img.id} seç`}
                style={{
                  padding: 0,
                  border: imageId === img.id ? "2px solid var(--pr)" : "2px solid transparent",
                  borderRadius: 8,
                  background: "none",
                  cursor: "pointer",
                }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.url} alt="" style={{ width: 64, height: 64, objectFit: "cover", borderRadius: 6, display: "block" }} />
              </button>
            ))}
          </div>
          <label style={{ display: "block", fontSize: "0.85rem", marginBottom: "0.3rem" }} htmlFor="ai-video-prompt">
            Sahne notu (isteğe bağlı)
          </label>
          <textarea
            id="ai-video-prompt"
            className="fi"
            rows={2}
            maxLength={PROMPT_MAX}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="Örn. kumaşın dökümünü gösteren yavaş bir dönüş, gün ışığı"
          />
          <label style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start", fontSize: "0.8rem", margin: "0.6rem 0" }}>
            <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
            <span>
              Videonun ürün sayfasında &quot;Yapay zekâ ile üretildi&quot; olarak etiketleneceğini ve ürünü olduğundan farklı
              (renk, desen, kumaş, logo vb.) göstermemesi gerektiğini biliyorum. Yanıltıcı ürün sunumu satıcı sözleşmesindeki
              yaptırımlara tabidir.
            </span>
          </label>
          {overview.priceMessage && (
            <p style={{ fontSize: "0.85rem", fontWeight: 600, marginBottom: "0.5rem" }}>{overview.priceMessage}</p>
          )}
          <button
            type="button"
            className="btn btn-pr btn-sm"
            disabled={busy || !acknowledged || imageId === null || overview.estimatedChargeTry === null}
            onClick={handleStart}
          >
            {busy ? "Başlatılıyor..." : overview.estimatedChargeTry ? `Video Üret (${overview.estimatedChargeTry} TL)` : "Video Üret"}
          </button>
        </>
      )}

      {message && (
        <p style={{ color: message.kind === "error" ? "var(--er)" : "var(--ok, #2e7d32)", fontSize: "0.85rem", marginTop: "0.5rem" }}>
          {message.text}
        </p>
      )}

      {jobs.length > 0 && (
        <div style={{ marginTop: "0.9rem", display: "grid", gap: "0.6rem" }}>
          {jobs.map((job) => (
            <div key={job.id} style={{ fontSize: "0.82rem", border: "1px solid var(--bd, #eee)", borderRadius: 8, padding: "0.5rem" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "0.5rem" }}>
                <strong>{AI_JOB_STATUS_LABEL[job.status]}</strong>
                <span>
                  {job.chargeTry ? `${job.chargeTry} TL` : IN_FLIGHT.has(job.status) ? `~${job.estimatedChargeTry} TL` : "0 TL"}
                </span>
              </div>
              {job.error && job.status !== "succeeded" && <div style={{ color: "var(--tx3)" }}>{job.error}</div>}
              {job.status === "succeeded" && job.outputUrl && (
                <>
                  <video
                    src={job.outputUrl}
                    controls
                    playsInline
                    preload="metadata"
                    style={{ width: "100%", maxWidth: 320, borderRadius: 8, background: "#000", display: "block", marginTop: "0.4rem" }}
                  />
                  {job.attachedAt ? (
                    <span style={{ fontSize: "0.75rem", color: "var(--tx3)" }}>Ürüne eklendi</span>
                  ) : (
                    <button type="button" className="btn btn-sec btn-sm" style={{ marginTop: "0.4rem" }} onClick={() => handleAttach(job.id)}>
                      Ürüne Ekle
                    </button>
                  )}
                </>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
