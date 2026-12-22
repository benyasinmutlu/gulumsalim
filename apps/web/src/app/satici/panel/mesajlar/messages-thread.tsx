"use client";

import VendorLoadFailure from "../vendor-load-failure";

import { useEffect, useRef, useState } from "react";
import { fetchJson, mutateJson } from "@/lib/client-api";
import type { ThreadMessage } from "@/lib/types";
import { handleVendorApiError } from "@/app/satici/vendor-form-helpers";
import { useUnreadSummary } from "../unread-summary-context";

export default function MessagesThread() {
  const [thread, setThread] = useState<ThreadMessage[] | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const sendingRef = useRef(false);
  const threadBoxRef = useRef<HTMLDivElement>(null);
  const { refresh: refreshUnread } = useUnreadSummary();

  // GET /vendor/messages yönetim mesajlarını okundu işaretler: rozetler güncellensin.
  async function load() {
    try {
      setThread(await fetchJson<ThreadMessage[]>("/vendor/messages"));
      refreshUnread();
    } catch (err) {
      setError(handleVendorApiError(err, "Mesajlar yüklenemedi"));
    }
  }

  const [initialLoadFailed, setInitialLoadFailed] = useState(false);
  useEffect(() => {
    void load().catch(() => setInitialLoadFailed(true));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // En yeni mesaj görünsün.
  useEffect(() => {
    const box = threadBoxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [thread]);

  // bkz. mağaza UI denetimi VU-9: iletişim bilgisi filtresi mesajı 400 ile
  // reddeder; API mesajı gösterilir ve taslak korunur. Ref, Enter'a hızlıca
  // iki kez basılınca ikinci isteğin atılmasını engeller.
  async function handleSend() {
    if (sendingRef.current || !draft.trim()) return;
    sendingRef.current = true;
    setSending(true);
    setError(null);
    try {
      await mutateJson("/vendor/messages", "POST", { message: draft.trim() });
      setDraft("");
      await load();
    } catch (err) {
      setError(handleVendorApiError(err, "Mesaj gönderilemedi"));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  if (initialLoadFailed) {
    return <VendorLoadFailure onRetry={() => {
      setInitialLoadFailed(false);
      void load().catch(() => setInitialLoadFailed(true));
    }} />;
  }

  return (
    <div className="card">
      <div className="ch">
        <h3>Yönetimle Mesajlaşma</h3>
      </div>
      <div ref={threadBoxRef} className="card-body" style={{ display: "flex", flexDirection: "column", gap: 10, minHeight: 200, maxHeight: 420, overflowY: "auto" }}>
        {thread === null ? (
          error ? null : <p>Yükleniyor...</p>
        ) : thread.length === 0 ? (
          <p style={{ fontSize: "0.85rem", color: "var(--tx3)" }}>Henüz mesaj yok. Aşağıdan destek ekibimize (yönetime) mesaj gönderebilirsiniz; mağazanız askıdayken de bu kanal açıktır.</p>
        ) : (
          thread.map((m) => (
            <div
              key={m.id}
              style={{
                alignSelf: m.sender === "vendor" ? "flex-end" : "flex-start",
                background: m.sender === "vendor" ? "var(--pr)" : "var(--s2)",
                color: m.sender === "vendor" ? "#fff" : "var(--tx)",
                padding: "8px 14px",
                borderRadius: 12,
                maxWidth: "75%",
              }}
            >
              {m.message}
            </div>
          ))
        )}
      </div>
      {error && (
        <div className="card-body" style={{ paddingTop: 0, paddingBottom: 8 }}>
          <p role="alert" style={{ color: "var(--er)", fontSize: "0.85rem", margin: 0 }}>
            {error}
            {thread === null && (
              <button type="button" className="btn btn-sec btn-sm" onClick={() => { setError(null); void load(); }} style={{ marginLeft: 12 }}>
                Tekrar Dene
              </button>
            )}
          </p>
        </div>
      )}
      <div className="card-body" style={{ display: "flex", gap: 8, paddingTop: 0 }}>
        <input
          className="fi"
          placeholder="Mesaj yaz..."
          maxLength={2000}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && handleSend()}
        />
        <button className="btn btn-pr" disabled={sending} onClick={handleSend}>
          Gönder
        </button>
      </div>
    </div>
  );
}
