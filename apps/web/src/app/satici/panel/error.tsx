"use client";

import { useEffect } from "react";
import Link from "next/link";

// bkz. mağaza UI denetimi VU-2: Finans sayfası bilinmeyen iade durumunda
// çöktüğünde satıcı "Application error" görüyordu. Panel sayfalarındaki
// render hataları artık sidebar/topbar korunarak panel içinde gösterilir
// (bu dosya panel layout.tsx'in altındaki sayfaları sarar).
export default function VendorPanelError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <div className="card">
      <div className="card-body">
        <div className="alert alert-er" role="alert">
          <i className="fas fa-triangle-exclamation" /> Bu sayfa yüklenirken beklenmeyen bir hata oluştu.
        </div>
        <p style={{ fontSize: "0.85rem", color: "var(--tx2)", margin: "12px 0 16px" }}>
          Tekrar deneyebilir ya da panel ana sayfasına dönebilirsiniz. Sorun sürerse lütfen Mesajlar bölümünden yönetime bildirin.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" className="btn btn-pr btn-sm" onClick={() => retry()}>
            Tekrar dene
          </button>
          <Link href="/satici/panel" className="btn btn-sec btn-sm">
            Panele Dön
          </Link>
        </div>
      </div>
    </div>
  );
}
