"use client";

export default function AdminError({ reset }: { reset: () => void }) {
  return (
    <div className="admin-panel-state">
      <p role="alert">Bu yönetim sayfası yüklenemedi.</p>
      <button type="button" className="btn btn-primary" onClick={reset}>Tekrar dene</button>
    </div>
  );
}
