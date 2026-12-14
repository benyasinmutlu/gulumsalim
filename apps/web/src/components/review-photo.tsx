"use client";

import { useRef } from "react";

export default function ReviewPhoto({src}:{src:string}) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button type="button" className="review-thumb" aria-label="Fotoğrafı büyüt" onClick={()=>dialog.current?.showModal()}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={src} loading="lazy" alt="Değerlendirme fotoğrafı"/>
    </button>
    <dialog className="photo-zoom" ref={dialog} aria-label="Değerlendirme fotoğrafı" onClick={e=>{if(e.target===dialog.current) dialog.current.close()}}>
      <button type="button" onClick={()=>dialog.current?.close()}>Kapat</button>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img loading="lazy" src={src} alt="Değerlendirme fotoğrafı"/>
    </dialog>
  </>;
}
