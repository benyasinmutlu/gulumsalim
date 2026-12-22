"use client";

import dynamic from "next/dynamic";
import { useRef, useState } from "react";
import type { TryOnKind } from "@/lib/tryon";

// "Üzerimde Dene": kullanıcı kendi fotoğrafını ekler; ürün, tarayıcıda
// çalışan modellerle (MediaPipe, Apache-2.0) fotoğraftaki duruşa göre
// üzerine giydirilir. Fotoğraf cihazdan çıkmaz (gizlilik + sıfır sunucu
// maliyeti).
//
// Bu dosya yalnız butonu içerir; pencere (virtual-tryon-dialog.tsx) ve
// görüntü işleme (lib/tryon-engine) ilk tıklamada ayrı parça olarak yüklenir,
// ürün sayfasının ilk JavaScript'ine girmez. Modeller de ancak pencere
// açılınca iner.
const TryOnDialog = dynamic(() => import("./virtual-tryon-dialog"), { ssr: false });

interface Props {
  /** Ürün fotoğrafları (ilk sıradaki varsayılan; en uygun olan otomatik seçilir). */
  productImages: string[];
  productName: string;
  /** upper: üst/dış giyim, lower: alt giyim, full: elbise/tulum (bkz. lib/tryon.ts). */
  kind?: TryOnKind;
}

export default function VirtualTryOn({ productImages, productName, kind = "upper" }: Props) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (productImages.length === 0) return null;
  // Üzerine gelince pencere kodunu önden indir: tıklamada beklemesin.
  const warm = () => void import("./virtual-tryon-dialog");
  return (
    <>
      <button ref={buttonRef} type="button" className="btn-tryon" aria-haspopup="dialog" onPointerEnter={warm} onFocus={warm} onClick={() => setOpen(true)}>
        <i className="fas fa-wand-magic-sparkles" aria-hidden="true" /> Üzerimde Dene
      </button>
      {open && (
        <TryOnDialog
          productImages={productImages}
          productName={productName}
          kind={kind}
          onClose={() => {
            setOpen(false);
            buttonRef.current?.focus();
          }}
        />
      )}
    </>
  );
}
