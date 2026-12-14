"use client";

export default function VendorLoadFailure({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="card vendor-state">
      <div className="card-body">
        <p className="alert alert-er" role="alert">Bilgiler yüklenemedi.</p>
        <button type="button" className="btn btn-sec" onClick={onRetry}>Tekrar dene</button>
      </div>
    </div>
  );
}
