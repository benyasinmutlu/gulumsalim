"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ClientApiError, fetchJson, mutateJson, uploadFile } from "@/lib/client-api";
import type { BulkImportRowResult } from "@/lib/types";

const TEMPLATE_CSV =
  'name,basePrice,categorySlug,description,brand,compareAtPrice,stockPerSize,sizes\nÖrnek Elbise,299.90,elbise,Açıklama metni,Marka Adı,349.90,25,"S,M,L"\n';

// [alan, etiket, zorunlu mu]
const FIELDS: [string, string, boolean][] = [
  ["name", "Ürün Adı", true],
  ["basePrice", "Fiyat", true],
  ["categorySlug", "Kategori", true],
  ["description", "Açıklama", false],
  ["brand", "Marka", false],
  // bkz. listeleme denetimi PL-12: compareAtPrice indirimden önceki (üstü
  // çizili) fiyattır; tablodaki "İndirimli Fiyat" sütunu ise satış fiyatıdır
  // ve salePrice alanına eşlenir (API Fiyat'ı üstü çizili fiyat yapar).
  ["compareAtPrice", "Eski Fiyat (üstü çizili)", false],
  ["salePrice", "İndirimli Satış Fiyatı (kampanya)", false],
  ["stock", "Stok Adedi (beden varsa her beden için)", false],
  ["sizes", "Bedenler (S,M,L)", false],
];

type Mapping = Record<string, string>;

interface DetectResult {
  columns: string[];
  autoMap: Mapping;
  sample: Record<string, string>[];
  rowCount: number;
  trendyol?: boolean;
  aiEnabled?: boolean;
}

interface AsyncImportStatus {
  progress?: number;
  state: "waiting" | "active" | "completed" | "failed" | string;
  result: { results: BulkImportRowResult[] } | null;
  failedReason?: string;
}

// bkz. satıcı paneli denetimi I6: sunucu küçük onaylı yüklemeyi hemen işler
// (201 { results }), büyüğünü kuyruğa alır (202 { jobId, queued: true }).
type ImportResponse = { results: BulkImportRowResult[]; dryRun?: boolean } | { jobId: string; total: number; queued?: true };

interface ImportCapabilities {
  aiEnabled: boolean;
  aiRowsPerImport: number;
  aiRowsPerDay: number;
  syncRowLimit: number;
  maxRows: number;
}

const DEFAULT_CAPABILITIES: ImportCapabilities = { aiEnabled: false, aiRowsPerImport: 50, aiRowsPerDay: 200, syncRowLimit: 200, maxRows: 5000 };

type StockMode = "draft" | "bulk" | "variant";
const QUEUED_JOB_KEY = "vendor-bulk-import-job";

function downloadFile(content: string, filename: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function downloadTemplate() {
  downloadFile(TEMPLATE_CSV, "urun-sablonu.csv", "text/csv;charset=utf-8");
}

function TrendyolPreview({ data, stockMode, bulkQuantity, quantities, onStock }: {
  data: NonNullable<BulkImportRowResult["trendyolPreview"]>;
  stockMode: StockMode;
  bulkQuantity: number;
  quantities: Record<string, number>;
  onStock: (row: number, value: number) => void;
}) {
  const colors = [...new Set(data.variants.map((variant) => variant.color ?? null))];
  return (
    <div>
      {data.images[0] && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={data.images[0].source} alt={`${data.images[0].color ?? "Ürün"} · Kapak önizleme`}
          loading="lazy" referrerPolicy="no-referrer" width={54} height={68}
          style={{ objectFit: "cover", borderRadius: 4, marginTop: 6 }} />
      )}
      {colors.map((color) => {
        const images = data.images.filter((image) => image.color === color);
        return (
          <details key={color ?? ""} style={{ marginTop: 6 }}>
            <summary>{color ?? "Renksiz"} · {images.length} görsel</summary>
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
              {images.map((image) => (
                // The API returns only validated Trendyol CDN URLs.
                // eslint-disable-next-line @next/next/no-img-element
                <img key={image.slot} src={image.source} alt={`${color ?? "Ürün"} · Görsel ${image.slot}`}
                  loading="lazy" referrerPolicy="no-referrer" width={54} height={68}
                  style={{ objectFit: "cover", borderRadius: 4 }} />
              ))}
            </div>
          </details>
        );
      })}
      <details style={{ marginTop: 8 }} open={stockMode === "variant" ? true : undefined}>
        <summary>{data.variants.length} varyant</summary>
        <ul style={{ marginTop: 8, paddingInlineStart: 16 }}>
          {data.variants.map((variant) => (
            <li key={variant.sourceRow} style={{ marginBottom: 6 }}>
              {[variant.color, variant.size, variant.barcode, variant.supplierStockCode].filter(Boolean).join(" · ")}
              {variant.priceOverride && ` · ${variant.priceOverride} ₺`}
              {stockMode === "variant" && variant.stockMissing ? (
                <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                  Stok
                  <input className="fi" type="number" min={0} max={1_000_000} step={1}
                    aria-label={`Excel satır ${variant.sourceRow} stok adedi`}
                    value={quantities[String(variant.sourceRow)] ?? ""}
                    onChange={(event) => onStock(variant.sourceRow, Number(event.target.value))}
                    style={{ width: 96 }} />
                </label>
              ) : ` · Stok ${variant.stockMissing && stockMode === "bulk" ? bulkQuantity : variant.stock}`}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function statusMeta(s: BulkImportRowResult["status"]): { cls: string; label: string } {
  if (s === "created") return { cls: "st-success", label: "Taslak eklendi" };
  if (s === "valid") return { cls: "st-info", label: "Geçerli" };
  return { cls: "st-warn", label: "Atlandı" };
}

function ResultsTable({ results, preview, stockMode, bulkQuantity, quantities, onStock }: {
  results: BulkImportRowResult[];
  preview: boolean;
  stockMode: StockMode;
  bulkQuantity: number;
  quantities: Record<string, number>;
  onStock: (row: number, value: number) => void;
}) {
  const ok = results.filter((r) => r.status === "created" || r.status === "valid").length;
  const skipped = results.length - ok;
  const issues = results.filter((row) => row.reason || row.warnings?.length || row.imageErrors?.length)
    .map(({ row, name, modelCode, status, reason, warnings, imageErrors }) =>
      ({ row, name, modelCode, status, reason, warnings, imageErrors }));
  return (
    <div className="card">
      <div className="ch">
        <h3>
          {preview ? "Önizleme" : "Sonuçlar"} — {ok} {preview ? "geçerli" : "taslak olarak eklendi"}
          {skipped > 0 && `, ${skipped} atlandı`}
        </h3>
        {issues.length > 0 && (
          <button className="btn btn-sec btn-sm" type="button" onClick={() =>
            downloadFile(JSON.stringify(issues, null, 2), "ice-aktarma-raporu.json", "application/json;charset=utf-8")}>
            Hata ve uyarı raporunu indir
          </button>
        )}
      </div>
      <div className="table-wrap">
        <table className="panel-records">
          <thead>
            <tr>
              <th>Satır</th>
              <th>Ad</th>
              <th>Durum</th>
              <th>{preview ? "Eklenecek bilgiler" : "Not"}</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r) => {
              const m = statusMeta(r.status);
              return (
                <tr key={`${r.row}-${r.name}`}>
                  <td data-label="Satır">{r.row}</td>
                  <td data-label="Ad">
                    {r.name}
                    {r.modelCode && <div style={{ fontSize: "0.8rem" }}>Model {r.modelCode}</div>}
                  </td>
                  <td data-label="Durum">
                    <span className={`st ${m.cls}`}>{m.label}</span>
                  </td>
                  <td style={{ fontSize: "0.8rem", color: "var(--tx3)" }}>
                    {r.changes && <div>{r.changes.category} · {r.changes.basePrice} ₺</div>}
                    {r.trendyolPreview && <TrendyolPreview data={r.trendyolPreview} stockMode={stockMode} bulkQuantity={bulkQuantity}
                      quantities={quantities} onStock={onStock} />}
                    {r.reason ?? (r.warnings?.length || r.changes ? null : "—")}
                    {r.imageErrors?.map(({ color, slot, message }) => (
                      <div key={JSON.stringify([color, slot])}>{color ?? "Renksiz"} · Görsel {slot} · {message}</div>
                    ))}
                    {/* bkz. listeleme denetimi PL-12: satırı atlatmayan fiyat
                        düzeltmeleri önizlemede de görünür. */}
                    {r.warnings?.map((w) => (
                      <div key={w} style={{ color: "var(--wa, #b26a00)" }}>
                        <i className="fas fa-triangle-exclamation" /> {w}
                      </div>
                    ))}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export default function BulkImportForm() {
  const [tab, setTab] = useState<"file" | "paste">("file");
  const [file, setFile] = useState<File | null>(null);
  const [columns, setColumns] = useState<string[] | null>(null);
  const [mapping, setMapping] = useState<Mapping>({});
  const [pasteText, setPasteText] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<BulkImportRowResult[] | null>(null);
  const [isPreview, setIsPreview] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [enrichMissing, setEnrichMissing] = useState(false);
  const [rowCount, setRowCount] = useState(0);
  const [trendyol, setTrendyol] = useState(false);
  const [stockMode, setStockMode] = useState<StockMode>("draft");
  const [bulkStock, setBulkStock] = useState("0");
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [progress, setProgress] = useState<number | null>(null);
  const [queuedJob, setQueuedJob] = useState<string | null>(null);
  // Canlıda AI anahtarı yoksa seçenek "AI ile" vaat etmez (bkz. denetim M7);
  // bilgi alınamazsa güvenli varsayılan: AI kapalı.
  const [capabilities, setCapabilities] = useState<ImportCapabilities>(DEFAULT_CAPABILITIES);

  useEffect(() => {
    setQueuedJob(window.sessionStorage.getItem(QUEUED_JOB_KEY));
    fetchJson<ImportCapabilities>("/vendor/products/bulk-import/capabilities").then(setCapabilities).catch(() => {});
  }, []);

  function rememberJob(jobId: string | null) {
    setQueuedJob(jobId);
    if (jobId) window.sessionStorage.setItem(QUEUED_JOB_KEY, jobId);
    else window.sessionStorage.removeItem(QUEUED_JOB_KEY);
  }

  function setVariantStock(row: number, value: number) {
    setQuantities((current) => ({ ...current, [String(row)]: value }));
  }

  const bulkQuantity = Number(bulkStock);
  const validStock = (quantity: number) => Number.isInteger(quantity) && quantity >= 0 && quantity <= 1_000_000;
  const stockReady = stockMode === "draft" ||
    (stockMode === "bulk" ? bulkStock.trim() !== "" && validStock(bulkQuantity) : Object.values(quantities).every(validStock));
  const hasMissingStock = results?.some((row) => row.trendyolPreview?.variants.some((variant) => variant.stockMissing)) ?? false;

  function resetResults() {
    setResults(null);
    setIsPreview(false);
    setError(null);
  }

  // Dosya seçilince: ham sütunları algıla + otomatik eşlemeyi doldur.
  async function handleFile(f: File | null) {
    setFile(f);
    setColumns(null);
    setMapping({});
    setRowCount(0);
    setTrendyol(false);
    setStockMode("draft");
    setBulkStock("0");
    setQuantities({});
    resetResults();
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) {
      setError("Toplu ürün dosyası en fazla 10 MB olabilir.");
      return;
    }
    setBusy(true);
    try {
      const d = await uploadFile<DetectResult>("/vendor/products/bulk-import?detect=1", f);
      setColumns(d.columns ?? []);
      setMapping(d.autoMap ?? {});
      setRowCount(d.rowCount ?? 0);
      setTrendyol(d.trendyol === true);
      if (typeof d.aiEnabled === "boolean") setCapabilities((current) => ({ ...current, aiEnabled: d.aiEnabled === true }));
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Dosya okunamadı");
    } finally {
      setBusy(false);
    }
  }

  function setField(field: string, value: string) {
    setMapping((m) => {
      const n = { ...m };
      if (value) n[field] = value;
      else delete n[field];
      return n;
    });
    setQuantities({});
    resetResults();
  }

  const mappingReady = !!(mapping.name && mapping.basePrice && mapping.categorySlug);

  async function waitForAsyncImport(jobId: string): Promise<BulkImportRowResult[]> {
    rememberJob(jobId);
    setProgress(0);
    for (let attempt = 0; attempt < 1200; attempt++) {
      const status = await fetchJson<AsyncImportStatus>(`/vendor/products/bulk-import/status/${encodeURIComponent(jobId)}`);
      setProgress(status.progress ?? 0);
      if (status.state === "completed" && status.result) {
        rememberJob(null);
        return status.result.results;
      }
      if (status.state === "failed") {
        rememberJob(null);
        throw new Error(status.failedReason ?? "Arka plan işi tamamlanamadı. Dosyayı yeniden yükleyebilirsiniz.");
      }
      await new Promise((resolve) => window.setTimeout(resolve, 3000));
    }
    throw new Error("Kuyruk beklemesi sürüyor. İlerlemeyi tekrar kontrol edebilirsiniz.");
  }

  // Onaylı yükleme yanıtı: küçük yükleme sonuçla, büyük yükleme iş kimliğiyle döner.
  async function finishCommit(response: ImportResponse): Promise<BulkImportRowResult[]> {
    if ("jobId" in response) return waitForAsyncImport(response.jobId);
    return response.results;
  }

  async function resumeQueue() {
    if (!queuedJob) return;
    setBusy(true);
    setError(null);
    try {
      setResults(await waitForAsyncImport(queuedJob));
      setIsPreview(false);
    } catch (err) {
      if (err instanceof ClientApiError && err.status === 404) rememberJob(null);
      setError(err instanceof Error ? err.message : "Kuyruk durumu alınamadı");
    } finally {
      setBusy(false);
    }
  }

  async function runFile(dryRun: boolean) {
    if (!file) {
      setError("Lütfen bir dosya seçin");
      return;
    }
    if (!mappingReady) {
      setError("Ürün Adı, Fiyat ve Kategori sütunlarını eşlemelisiniz.");
      return;
    }
    if (!dryRun && trendyol && !stockReady) {
      setError("Stok adedi 0 ile 1.000.000 arasında bir tam sayı olmalı.");
      return;
    }
    setBusy(true);
    setProgress(null);
    setError(null);
    try {
      const mq = encodeURIComponent(JSON.stringify(mapping));
      if (dryRun) {
        const data = await uploadFile<{ results: BulkImportRowResult[] }>(`/vendor/products/bulk-import?mapping=${mq}&dryRun=1`, file);
        setResults(data.results);
        setIsPreview(true);
        return;
      }
      // Trendyol dosyası (görseller + eksik stok seçeneği) her zaman kuyrukta
      // işlenir. Diğer dosyalarda sunucu karar verir: küçük yükleme hemen
      // biter, büyük yükleme ya da AI tamamlama kuyruğa alınır (bkz. denetim I6).
      const stockOptions = stockMode === "bulk" ? { mode: stockMode, quantity: bulkQuantity }
        : stockMode === "variant" ? { mode: stockMode, quantities } : { mode: stockMode };
      const response = trendyol
        ? await uploadFile<ImportResponse>(
          `/vendor/products/bulk-import/async?mapping=${mq}${enrichMissing ? "&enrichMissing=1" : ""}`,
          file, { stockOptions: JSON.stringify(stockOptions) },
        )
        : await uploadFile<ImportResponse>(`/vendor/products/bulk-import?mapping=${mq}${enrichMissing ? "&enrichMissing=1" : ""}`, file);
      setResults(await finishCommit(response));
      setIsPreview(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "İşlem başarısız oldu");
    } finally {
      setBusy(false);
    }
  }

  async function runPaste(dryRun: boolean) {
    if (!pasteText.trim()) {
      setError("Lütfen tablo verisini yapıştırın");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      // Sunucu büyük yapıştırmayı (ya da AI tamamlamayı) kuyruğa alır ve iş
      // kimliği döner; küçük yapıştırma hemen sonuçlanır (bkz. denetim I6).
      const data = await mutateJson<ImportResponse>("/vendor/products/bulk-import/paste", "POST", {
        csvText: pasteText,
        dryRun,
        enrichMissing: dryRun ? false : enrichMissing,
      });
      setResults(await finishCommit(data));
      setIsPreview(dryRun);
      if (!dryRun) setPasteText("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "İşlem başarısız oldu");
    } finally {
      setBusy(false);
    }
  }

  const validCount = results?.filter((r) => r.status === "valid").length ?? 0;
  const createdCount = results?.filter((r) => r.status === "created").length ?? 0;

  return (
    <div>
      <div className="card">
        <div className="ch" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3>Toplu Ürün Yükle</h3>
          <button className="btn btn-sec btn-sm" onClick={downloadTemplate} type="button">
            <i className="fas fa-download" /> Şablon İndir
          </button>
        </div>
        <div className="card-body">
          <p style={{ fontSize: "0.85rem", color: "var(--tx3)", marginBottom: 12 }}>
            <strong>CSV, Excel (.xlsx), JSON, JSONL</strong> kabul edilir (eski <strong>.xls</strong> desteklenmez, .xlsx olarak kaydedin).
            Dosyanı seç → sütunlar otomatik eşlenir (gerekiyorsa elle değiştir) → <strong>Önizle</strong> → <strong>Onayla ve Yükle</strong>.
            Sütun adların ne olursa olsun eşleyebilirsin; Türkçe Excel&apos;in noktalı virgüllü CSV dosyaları da okunur. <strong>Bedenler</strong>{" "}
            (ör. <code>S,M,L</code>) girilmişse stok değeri <strong>her beden için ayrı ayrı</strong> uygulanır; örneğin stok 3 ve üç beden toplam 9 adettir.
          </p>
          {/* bkz. satıcı paneli denetimi I3: eski metin "Stok girersen ürün hemen
              satılabilir" diyordu; oysa yüklenen ürünler taslak olarak eklenir ve
              yayına almak için en az bir fotoğraf gerekir. */}
          <div className="alert alert-wa" role="note" style={{ fontSize: "0.85rem", marginBottom: 12 }}>
            <i className="fas fa-circle-info" />
            <span>
              Yüklenen ürünler <strong>taslak</strong> olarak eklenir, hemen satışa çıkmaz. Ürün yayına alınmadan önce en az bir fotoğraf
              gerekir; Trendyol Excel&apos;i dışındaki dosyalarda fotoğraf bulunmadığından her ürüne fotoğraf ekleyin. Ardından{" "}
              <Link href="/satici/panel/urunler?status=draft">Ürünlerim › Taslaklar</Link> listesinden ürünleri seçip toplu olarak yayına alabilirsiniz.
              {` ${capabilities.syncRowLimit} satırdan büyük yüklemeler arka planda işlenir; sayfadan ayrılsanız da devam eder.`}
            </span>
          </div>
          {/* bkz. listeleme denetimi PL-12: eski fiyat / indirimli fiyat ayrımı. */}
          <p style={{ fontSize: "0.85rem", color: "var(--tx3)", marginBottom: 12 }}>
            <strong>Eski Fiyat (üstü çizili)</strong>: indirimden önceki fiyat; satış fiyatından yüksek ve en fazla 5 katı olmalı.
            Tablonuzda bir <strong>İndirimli Fiyat</strong> sütunu varsa onu <strong>İndirimli Satış Fiyatı</strong> alanına eşleyin: ürün o fiyattan satılır,
            Fiyat sütunu üstü çizili eski fiyat olarak gösterilir.
          </p>

          <div className="tab-nav" style={{ marginBottom: 16 }}>
            <button type="button" className={`tab-btn ${tab === "file" ? "active" : ""}`} onClick={() => setTab("file")}>
              <i className="fas fa-file-arrow-up" /> Dosya Yükle
            </button>
            <button type="button" className={`tab-btn ${tab === "paste" ? "active" : ""}`} onClick={() => setTab("paste")}>
              <i className="fas fa-paste" /> Excel&apos;den Yapıştır
            </button>
          </div>

          <label className="ga-consent bulk-ai-option">
            <input type="checkbox" checked={enrichMissing} onChange={(event) => setEnrichMissing(event.target.checked)} />
            {/* bkz. satıcı paneli denetimi M7: AI yapılandırılmamışken (canlıda
                anahtar yok) seçenek AI vaadinde bulunmaz, kural tabanlı olduğunu söyler. */}
            {capabilities.aiEnabled ? (
              <span>
                <strong>Eksik alanları AI ile tamamla</strong>
                <small>
                  Açıklama ve tanınmayan kategori önerileri onaylı yükleme sırasında hazırlanır: yüklemedeki ilk {capabilities.aiRowsPerImport} ürün
                  (günde en fazla {capabilities.aiRowsPerDay}) AI ile, kalanı kural tabanlı tamamlanır. AI ile tamamlama arka planda çalışır.
                  Önizleme ek AI çağrısı yapmaz.
                </small>
              </span>
            ) : (
              <span>
                <strong>Eksik açıklama ve kategoriyi kural tabanlı tamamla</strong>
                <small>
                  Açıklaması boş ya da kategorisi tanınmayan satırlara onaylı yükleme sırasında kural tabanlı öneri eklenir (yapay zekâ kullanılmaz).
                  Önizleme bu önerileri göstermez.
                </small>
              </span>
            )}
          </label>

          {tab === "file" ? (
            <>
              <div className="file-drop">
                <input
                  type="file"
                  disabled={busy}
                  accept=".csv,.tsv,.xlsx,.json,.jsonl,.ndjson,text/csv,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
                />
                <i className="fas fa-file-arrow-up" />
                <p>{file ? file.name : "Dosya seçmek için tıklayın"}</p>
                <small>CSV · Excel (.xlsx) · JSON · JSONL · en fazla 10 MB</small>
              </div>

              {columns && (
                <div style={{ marginTop: 16, border: "1px solid var(--br)", borderRadius: 12, padding: 16, background: "var(--bg)" }}>
                  <p style={{ fontSize: 13, fontWeight: 700, marginBottom: 10 }}>
                    <i className="fas fa-diagram-project" /> Sütun Eşleme
                    <span style={{ fontWeight: 400, color: "var(--tx3)" }}> — {columns.length} sütun, {rowCount} ürün satırı algılandı</span>
                  </p>
                  {FIELDS.map(([field, label, req]) => (
                    <div key={field} className="row2" style={{ alignItems: "center", marginBottom: 8 }}>
                      <label style={{ fontSize: 13, fontWeight: 600 }}>
                        {label}
                        {req && <span style={{ color: "var(--er)" }}> *</span>}
                      </label>
                      <select className="fi" disabled={busy} value={mapping[field] ?? ""} onChange={(e) => setField(field, e.target.value)}>
                        <option value="">— seçilmedi —</option>
                        {columns.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              )}

              {trendyol && isPreview && hasMissingStock && (
                <fieldset disabled={busy} style={{ marginTop: 16, padding: 12, border: "1px solid var(--br)" }}>
                  <legend>Stok bilgisi eksik varyantlar</legend>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                    {([
                      ["draft", "Sıfır stoklu taslak"],
                      ["bulk", "Her eksik varyanta aynı stok"],
                      ["variant", "Varyant bazlı stok girişi"],
                    ] as const).map(([mode, label]) => (
                      <label key={mode}>
                        <input type="radio" name="trendyol-stock" checked={stockMode === mode}
                          onChange={() => setStockMode(mode)} /> {label}
                      </label>
                    ))}
                  </div>
                  {stockMode === "bulk" && <label>
                    Varyant başına stok
                    <input className="fi" type="number" min={0} max={1_000_000} step={1}
                      value={bulkStock} onChange={(event) => setBulkStock(event.target.value)} />
                  </label>}
                  {stockMode === "variant" && <p>Stokları aşağıdaki varyant listelerine girin. Boş alanlar sıfır stokla kaydedilir.</p>}
                </fieldset>
              )}
              <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                <button className="btn btn-sec" onClick={() => runFile(true)} disabled={busy || !file || !mappingReady}>
                  {busy ? "İşleniyor..." : "Önizle"}
                </button>
                {isPreview && validCount > 0 && (
                  <button className="btn btn-pr" onClick={() => runFile(false)} disabled={busy || (trendyol && !stockReady)}>
                    <i className="fas fa-check" /> Onayla ve Yükle ({validCount})
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <textarea
                className="fi"
                rows={8}
                placeholder={"Excel'deki hücreleri kopyalayıp buraya yapıştırın (ilk satır başlık). Sütunlar otomatik eşlenir."}
                value={pasteText}
                onChange={(e) => {
                  setPasteText(e.target.value);
                  resetResults();
                }}
              />
              <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap" }}>
                <button className="btn btn-sec" onClick={() => runPaste(true)} disabled={busy || !pasteText.trim()}>
                  {busy ? "İşleniyor..." : "Önizle"}
                </button>
                {isPreview && validCount > 0 && (
                  <button className="btn btn-pr" onClick={() => runPaste(false)} disabled={busy}>
                    <i className="fas fa-check" /> Onayla ve İçe Aktar ({validCount})
                  </button>
                )}
              </div>
            </>
          )}

          {progress !== null && (busy || queuedJob) && (
            <div role="status" style={{ marginTop: 12 }}>
              <progress max={100} value={progress} aria-label="İçe aktarma ilerlemesi" /> %{progress}
            </div>
          )}
          {queuedJob && !busy && <button type="button" className="btn btn-sec" onClick={resumeQueue}>İlerlemeyi tekrar kontrol et</button>}
          {error && <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem", marginTop: 8 }}>{error}</p>}
          {results && !isPreview && createdCount > 0 && (
            <div className="alert alert-ok" role="status" style={{ marginTop: 12 }}>
              <i className="fas fa-circle-check" />
              <span>
                {createdCount} ürün taslak olarak eklendi. Fotoğraflarını ekleyip yayına almak için taslaklarınızı açın.{" "}
                <Link href="/satici/panel/urunler?status=draft" className="btn btn-pr btn-sm">Taslak ürünlerimi aç</Link>
              </span>
            </div>
          )}
        </div>
      </div>

      {results && <ResultsTable results={results} preview={isPreview} stockMode={stockMode} bulkQuantity={bulkQuantity}
        quantities={quantities} onStock={setVariantStock} />}
    </div>
  );
}
