"use client";

import Modal from "@/components/modal";

// bkz. mağaza UI denetimi VU-7: geri alınamayan işlemler (teslim edildi, iade
// reddi, iptal, kanal bağlantısını kaldırma) tek dokunuşla tetiklenmesin diye
// components/modal.tsx üzerine ince bir onay penceresi.
export default function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel,
  danger = false,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  children: React.ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal open={open} onClose={busy ? () => {} : onClose} title={title}>
      <div style={{ fontSize: "0.9rem", lineHeight: 1.5, color: "var(--tx2)" }}>{children}</div>
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18, flexWrap: "wrap" }}>
        <button type="button" className="btn btn-sec btn-sm" onClick={onClose} disabled={busy}>
          Vazgeç
        </button>
        <button type="button" className={`btn btn-sm ${danger ? "btn-danger" : "btn-pr"}`} onClick={onConfirm} disabled={busy}>
          {busy ? "İşleniyor..." : confirmLabel}
        </button>
      </div>
    </Modal>
  );
}
