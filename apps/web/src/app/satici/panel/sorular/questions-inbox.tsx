"use client";

import VendorLoadFailure from "../vendor-load-failure";

import { useEffect, useState } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorQuestion } from "@/lib/types";
import { CATEGORY_META, classifyMessage, REPLY_TEMPLATES } from "@/lib/message-moderation";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";

type Filter = "pending" | "answered" | "all";

export default function QuestionsInbox() {
  const [questions, setQuestions] = useState<VendorQuestion[] | null>(null);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [busyId, setBusyId] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>("pending");
  const [loadError, setLoadError] = useState<string | null>(null);
  const [answerErrors, setAnswerErrors] = useState<Record<number, string>>({});
  // Cevabı düzeltilen soru (aynı PATCH ucu, aynı iletişim bilgisi filtresi).
  const [editingId, setEditingId] = useState<number | null>(null);

  // bkz. mağaza UI denetimi VU-5: yükleme hatasında sonsuz "Yükleniyor..."
  // yerine hata + "Tekrar Dene"; 401'de giriş sayfasına yönlendirilir.
  async function load() {
    try {
      setQuestions(await fetchJson<VendorQuestion[]>("/vendor/questions"));
      setLoadError(null);
    } catch (err) {
      setLoadError(handleVendorApiError(err, "Sorular yüklenemedi"));
    }
  }

  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  useEffect(() => {
    void load().catch(() => setInitialLoadFailed(true));
  }, []);

  // bkz. mağaza UI denetimi VU-9: iletişim bilgisi filtresi cevabı 400 ile
  // reddeder; API mesajı sorunun altında gösterilir, taslak korunur.
  async function answer(id: number) {
    const text = (drafts[id] ?? "").trim();
    if (!text) return;
    setBusyId(id);
    setAnswerErrors((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      await mutateJson(`/vendor/questions/${id}`, "PATCH", { answer: text });
      setEditingId((current) => (current === id ? null : current));
      setDrafts((d) => {
        const next = { ...d };
        delete next[id];
        return next;
      });
      await load();
    } catch (err) {
      setAnswerErrors((prev) => ({ ...prev, [id]: handleVendorApiError(err, "Cevap gönderilemedi") }));
    } finally {
      setBusyId(null);
    }
  }

  const pendingCount = questions?.filter((q) => !q.answer).length ?? 0;
  const flaggedCount =
    questions?.filter((q) => {
      const c = classifyMessage(q.question).category;
      return c === "abuse" || c === "spam";
    }).length ?? 0;
  const visible =
    questions === null
      ? null
      : questions.filter((q) => (filter === "pending" ? !q.answer : filter === "answered" ? !!q.answer : true));

  if (initialLoadFailed) {
    return <VendorLoadFailure onRetry={() => {
      setInitialLoadFailed(false);
      void load().catch(() => setInitialLoadFailed(true));
    }} />;
  }

  return (
    <>
      <div className="tab-nav">
        <button type="button" className={`tab-btn${filter === "pending" ? " active" : ""}`} onClick={() => setFilter("pending")}>
          <i className="fas fa-clock" /> Bekleyen{pendingCount > 0 && <span className="badge-count">{pendingCount}</span>}
        </button>
        <button type="button" className={`tab-btn${filter === "answered" ? " active" : ""}`} onClick={() => setFilter("answered")}>
          <i className="fas fa-check" /> Cevaplanan
        </button>
        <button type="button" className={`tab-btn${filter === "all" ? " active" : ""}`} onClick={() => setFilter("all")}>
          Tümü
        </button>
      </div>
      <div className="card">
        <div className="ch" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <h3>
            <i className="fas fa-question-circle" style={{ color: "var(--pr)" }} /> Müşteri Soruları
          </h3>
          {flaggedCount > 0 && (
            <span className="st st-danger">
              <i className="fas fa-triangle-exclamation" /> {flaggedCount} işaretli
            </span>
          )}
        </div>
        {visible === null ? (
          <div className="card-body">
            {loadError ? (
              <div className="alert alert-er" role="alert">
                <i className="fas fa-exclamation-circle" /> {loadError}
                <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
                  Tekrar Dene
                </button>
              </div>
            ) : (
              "Yükleniyor..."
            )}
          </div>
        ) : visible.length === 0 ? (
          <div className="empty">
            <i className="fas fa-question-circle" />
            <p>Bu filtrede soru bulunmuyor.</p>
          </div>
        ) : (
          <div className="card-body" style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
            {visible.map((q) => {
              const cls = classifyMessage(q.question);
              const meta = CATEGORY_META[cls.category];
              return (
                <div
                  key={q.id}
                  style={{ background: "var(--bg)", border: "1px solid var(--br)", borderRadius: "var(--radius)", padding: "16px" }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: "0.5rem", flexWrap: "wrap" }}>
                    <strong>
                      {q.customerName} · <span style={{ fontWeight: 400, color: "var(--tx3)" }}>{q.productName}</span>
                    </strong>
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      {cls.category !== "normal" && (
                        <span className={`st ${meta.cls}`}>
                          <i className={`fas ${meta.icon}`} /> {meta.label}
                        </span>
                      )}
                      <span style={{ fontSize: "12px", color: "var(--tx3)" }}>{new Date(q.createdAt).toLocaleDateString("tr-TR", { timeZone: "Europe/Istanbul" })}</span>
                    </div>
                  </div>
                  <p>{cls.maskedText}</p>

                  {q.answer && editingId !== q.id ? (
                    <div style={{ marginTop: "10px", padding: "10px 12px", background: "var(--s2)", borderRadius: "8px", fontSize: "13px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <strong>
                          <i className="fas fa-store" /> Cevabınız:
                        </strong>
                        <button
                          type="button"
                          className="btn btn-sec btn-sm"
                          onClick={() => {
                            setEditingId(q.id);
                            setDrafts((d) => ({ ...d, [q.id]: q.answer ?? "" }));
                          }}
                        >
                          <i className="fas fa-pen" /> Düzenle
                        </button>
                      </div>
                      <p>{q.answer}</p>
                    </div>
                  ) : (
                    <div style={{ marginTop: "0.75rem" }}>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                        <span style={{ fontSize: 11, color: "var(--tx3)", alignSelf: "center" }}>Hazır cevap:</span>
                        {REPLY_TEMPLATES.map((t) => (
                          <button
                            key={t.label}
                            type="button"
                            className="btn btn-sec btn-sm"
                            title={t.text}
                            onClick={() => setDrafts((d) => ({ ...d, [q.id]: t.text }))}
                          >
                            {t.label}
                          </button>
                        ))}
                      </div>
                      <textarea
                        className="fi"
                        rows={2}
                        placeholder="Cevabınızı yazın..."
                        maxLength={2000}
                        value={drafts[q.id] ?? ""}
                        onChange={(e) => setDrafts((d) => ({ ...d, [q.id]: e.target.value }))}
                      />
                      {answerErrors[q.id] && (
                        <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem", marginTop: 6 }}>
                          {answerErrors[q.id]}
                        </p>
                      )}
                      <div style={{ display: "flex", gap: 6, marginTop: "8px" }}>
                        <button className="btn btn-pr btn-sm" onClick={() => answer(q.id)} disabled={busyId === q.id}>
                          {busyId === q.id ? "Gönderiliyor..." : editingId === q.id ? "Cevabı Güncelle" : "Cevapla"}
                        </button>
                        {editingId === q.id && (
                          <button type="button" className="btn btn-sec btn-sm" onClick={() => setEditingId(null)} disabled={busyId === q.id}>
                            Vazgeç
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
