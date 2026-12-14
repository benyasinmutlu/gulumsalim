"use client";

import { useEffect, useState } from "react";
import { fetchJson } from "@/lib/client-api";
import { AI_JOB_STATUS_LABEL, type AdminAiJob, type AdminAiVendorSummary } from "@/lib/ai-types";

function currentMonth(): string {
  // İstanbul ayı (UTC+3)
  return new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString().slice(0, 7);
}

function kurus(value: string): number {
  return Math.round(Number(value) * 100);
}

function tl(kurusValue: number): string {
  return (kurusValue / 100).toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Satıcı yapay zekâ üretimleri: fal.ai maliyeti (TL) / satıcıdan alınan /
// platform marjı. Tahsil edilecek tutarın tek kaynağı iş satırındaki
// charge_try'dır; fal faturasıyla ay sonunda karşılaştırılmalıdır.
export default function AiJobsTable() {
  const [month, setMonth] = useState(currentMonth());
  const [summary, setSummary] = useState<AdminAiVendorSummary[] | null>(null);
  const [jobs, setJobs] = useState<AdminAiJob[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    fetchJson<{ items: AdminAiVendorSummary[] }>(`/admin/ai/summary?month=${month}`)
      .then((res) => setSummary(res.items))
      .catch(() => setError("Özet yüklenemedi"));
  }, [month]);

  useEffect(() => {
    fetchJson<{ items: AdminAiJob[] }>("/admin/ai/jobs?limit=100")
      .then((res) => setJobs(res.items))
      .catch(() => setError("Üretimler yüklenemedi"));
  }, []);

  const totals = (summary ?? []).reduce(
    (acc, row) => ({ cost: acc.cost + kurus(row.costTry), charge: acc.charge + kurus(row.chargeTry) }),
    { cost: 0, charge: 0 },
  );

  return (
    <div>
      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Yapay Zekâ Kullanımı (satıcı bazında)</h2>
          <input type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} aria-label="Ay" />
        </div>
        <div className="admin-card-body">
          {error && <p style={{ color: "var(--admin-danger, #c62828)" }}>{error}</p>}
          {!summary ? (
            "Yükleniyor..."
          ) : summary.length === 0 ? (
            "Bu ay yapay zekâ üretimi yok."
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>Mağaza</th>
                  <th>Başarılı</th>
                  <th>Başarısız</th>
                  <th>fal maliyeti (TL)</th>
                  <th>Satıcıdan alınan (TL)</th>
                  <th>Marj (TL)</th>
                </tr>
              </thead>
              <tbody>
                {summary.map((row) => (
                  <tr key={row.vendorId}>
                    <td>{row.storeName}</td>
                    <td>{row.succeeded}</td>
                    <td>{row.failed}</td>
                    <td>{tl(kurus(row.costTry))}</td>
                    <td>{tl(kurus(row.chargeTry))}</td>
                    <td>{tl(kurus(row.chargeTry) - kurus(row.costTry))}</td>
                  </tr>
                ))}
                <tr>
                  <td><strong>Toplam</strong></td>
                  <td />
                  <td />
                  <td><strong>{tl(totals.cost)}</strong></td>
                  <td><strong>{tl(totals.charge)}</strong></td>
                  <td><strong>{tl(totals.charge - totals.cost)}</strong></td>
                </tr>
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div className="admin-card">
        <div className="admin-card-header">
          <h2>Son Üretimler</h2>
        </div>
        <div className="admin-card-body">
          {!jobs ? (
            "Yükleniyor..."
          ) : jobs.length === 0 ? (
            "Henüz üretim yok."
          ) : (
            <table className="admin-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Tarih</th>
                  <th>Mağaza</th>
                  <th>Durum</th>
                  <th>Maliyet</th>
                  <th>Kur</th>
                  <th>Tahsil</th>
                  <th>Video</th>
                </tr>
              </thead>
              <tbody>
                {jobs.map((job) => (
                  <tr key={job.id}>
                    <td>{job.id}</td>
                    <td>{new Date(job.createdAt).toLocaleString("tr-TR", { timeZone: "Europe/Istanbul" })}</td>
                    <td>{job.storeName}</td>
                    <td title={job.error ?? undefined}>{AI_JOB_STATUS_LABEL[job.status]}</td>
                    <td>${job.costUsd} / {job.costTry} TL</td>
                    <td>{job.fxRate} ({job.fxSource})</td>
                    <td>{job.chargeTry ? `${job.chargeTry} TL` : "—"}</td>
                    <td>
                      {job.outputUrl ? (
                        <a href={job.outputUrl} target="_blank" rel="noopener noreferrer">
                          İzle{job.attachedAt ? " (ürüne eklendi)" : ""}
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </div>
  );
}
