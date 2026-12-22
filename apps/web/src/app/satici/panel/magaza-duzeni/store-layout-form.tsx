"use client";


import { useEffect, useState } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { VendorStoreLayoutSection } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";

const SECTION_LABEL: Record<VendorStoreLayoutSection["type"], string> = {
  collections: "Koleksiyonlar",
  products: "Ürünler",
  about: "Hakkımızda",
  slider: "Slider",
  social: "Sosyal Medya Gönderileri",
  discount: "İndirimli Ürünler Vitrini",
  favorites: "Sevdikleriniz",
  recently_viewed: "Son Baktıklarınız",
};

interface Props {
  onSaved?: () => void;
}

export default function StoreLayoutForm({ onSaved }: Props) {
  const [sections, setSections] = useState<VendorStoreLayoutSection[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  // bkz. mağaza UI denetimi VU-5: yükleme/kaydetme hataları gösterilir;
  // 401'de giriş sayfasına yönlendirilir.
  async function load() {
    setError(null);
    try {
      setSections(await fetchJson<VendorStoreLayoutSection[]>("/vendor/store-layout"));
    } catch (err) {
      setError(handleVendorApiError(err, "Mağaza düzeni yüklenemedi"));
    }
  }

  useEffect(() => {
    load();
  }, []);

  function toggle(type: VendorStoreLayoutSection["type"]) {
    setSections((prev) => prev?.map((s) => (s.type === type ? { ...s, visible: !s.visible } : s)) ?? null);
  }

  // Admin anasayfa-bölümleri sürükle-bırak sıralamasıyla aynı desen -
  // yukarı/aşağı ok tuşlarından daha hızlı, tüm listeyi tek harekette
  // yeniden sıralar (bkz. kullanıcı isteği: "yeni özellikler ekle").
  function handleDragStart(index: number) {
    setDragIndex(index);
  }

  function handleDragOver(index: number, e: React.DragEvent) {
    e.preventDefault();
    if (index !== dragOverIndex) setDragOverIndex(index);
  }

  function handleDrop(targetIndex: number) {
    setDragOverIndex(null);
    setSections((prev) => {
      if (dragIndex === null || !prev || dragIndex === targetIndex) return prev;
      const next = [...prev];
      const [moved] = next.splice(dragIndex, 1);
      next.splice(targetIndex, 0, moved!);
      return next;
    });
    setDragIndex(null);
  }

  // Dokunmatik ekranlarda HTML5 sürükle-bırak çalışmaz; yukarı/aşağı
  // düğmeleri telefonda da (ve klavyeyle) sıralamayı mümkün kılar.
  function move(index: number, delta: -1 | 1) {
    setSections((prev) => {
      if (!prev) return prev;
      const target = index + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[index], next[target]] = [next[target]!, next[index]!];
      return next;
    });
  }

  async function handleSave() {
    if (!sections) return;
    setSaving(true);
    setMessage(null);
    setError(null);
    try {
      await mutateJson("/vendor/store-layout", "PATCH", { sections });
      setMessage("Kaydedildi.");
      onSaved?.();
    } catch (err) {
      setError(handleVendorApiError(err, "Mağaza düzeni kaydedilemedi"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <div className="ch">
        <h3>Mağaza Düzeni</h3>
      </div>
      <div className="card-body">
        <p style={{ fontSize: "0.85rem", color: "var(--tx3)", marginBottom: 16 }}>
          Mağaza profil sayfanızda bölümlerin sırasını ve görünürlüğünü ayarlayın. Sıralamak için satırı sürükleyin ya da
          ok düğmelerini kullanın.
        </p>
        {sections === null ? (
          error ? (
            <div className="alert alert-er" role="alert">
              <i className="fas fa-exclamation-circle" /> {error}
              <button type="button" className="btn btn-sec btn-sm" onClick={() => void load()} style={{ marginLeft: 12 }}>
                Tekrar Dene
              </button>
            </div>
          ) : (
            <p>Yükleniyor...</p>
          )
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {sections.map((s, i) => (
              <div
                key={s.type}
                draggable
                onDragStart={() => handleDragStart(i)}
                onDragOver={(e) => handleDragOver(i, e)}
                onDrop={() => handleDrop(i)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 12,
                  padding: "10px 14px",
                  background: "var(--s2)",
                  borderRadius: 10,
                  cursor: "grab",
                  opacity: dragIndex === i ? 0.4 : 1,
                  borderTop: dragOverIndex === i && dragIndex !== null && dragIndex !== i ? "2px solid var(--pr)" : "2px solid transparent",
                }}
              >
                <i className="fas fa-grip-vertical" style={{ color: "var(--tx3)" }} aria-hidden="true" />
                <span style={{ flex: 1, minWidth: 0 }}>{SECTION_LABEL[s.type]}</span>
                <div style={{ display: "flex", gap: 4 }}>
                  <button
                    type="button"
                    className="btn-icon"
                    style={{ width: 40 }}
                    aria-label={`${SECTION_LABEL[s.type]} bölümünü yukarı taşı`}
                    title="Yukarı taşı"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    <i className="fas fa-arrow-up" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="btn-icon"
                    style={{ width: 40 }}
                    aria-label={`${SECTION_LABEL[s.type]} bölümünü aşağı taşı`}
                    title="Aşağı taşı"
                    disabled={i === sections.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <i className="fas fa-arrow-down" aria-hidden="true" />
                  </button>
                </div>
                <label className="toggle">
                  <input type="checkbox" checked={s.visible} onChange={() => toggle(s.type)} />
                  <span className="slider" />
                </label>
              </div>
            ))}
          </div>
        )}
        {message && <p style={{ fontSize: "0.85rem", color: "var(--ok)", marginTop: 12 }}>{message}</p>}
        {error && sections !== null && (
          <p role="alert" style={{ fontSize: "0.85rem", color: "var(--er)", marginTop: 12 }}>
            {error}
          </p>
        )}
        <button className="btn btn-pr" style={{ marginTop: 16 }} onClick={handleSave} disabled={saving || !sections}>
          {saving ? "Kaydediliyor..." : "Kaydet"}
        </button>
      </div>
    </div>
  );
}
