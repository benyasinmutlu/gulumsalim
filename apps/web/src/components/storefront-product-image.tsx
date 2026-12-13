"use client";

import { useState } from "react";

export default function StorefrontProductImage({
  src,
  alt,
  loading,
}: {
  src: string;
  alt: string;
  loading: "eager" | "lazy";
}) {
  const [failed, setFailed] = useState(false);

  if (!src.trim() || failed) {
    return <span className="storefront-image-placeholder">Görsel yok</span>;
  }

  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src} alt={alt} loading={loading} decoding="async" draggable={false} onError={() => setFailed(true)} />;
}
