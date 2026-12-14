"use client";

import ReviewPhoto from "@/components/review-photo";
import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { ClientApiError, mutateJson, uploadFile } from "@/lib/client-api";

export default function ReviewForm({ slug, loggedIn }: { slug: string; loggedIn: boolean }) {
  const router = useRouter();
  const [rating, setRating] = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [comment, setComment] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [photo,setPhoto] = useState<File>();
  const input = useRef<HTMLInputElement>(null);
  const [preview,setPreview] = useState("");
  useEffect(()=>{
    if(!photo) return;
    const url=URL.createObjectURL(photo);
    setPreview(url);
    return ()=>URL.revokeObjectURL(url);
  },[photo]);
  function clearPhoto(){
    if(input.current) input.current.value="";
    setPhoto(undefined);
    setPreview("");
  }

  if (!loggedIn) {
    return (
      <p style={{ fontSize: "0.85rem" }}>
        <a href={`/giris?redirect=/urun/${slug}`}>Giriş yapın</a> ve bu ürünü değerlendirin.
      </p>
    );
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (rating === 0) {
      setError("Lütfen bir puan seçin");
      return;
    }
    setLoading(true);
    setError(null);
    setMessage(null);
    try {
      if(photo) {
        await uploadFile(`/products/${slug}/reviews`,photo,{rating:String(rating),...(comment?{comment}:{})});
        clearPhoto();
      } else await mutateJson(`/products/${slug}/reviews`, "POST", { rating, comment: comment || undefined });
      setMessage("Değerlendirmeniz gönderildi, onaylandıktan sonra yayınlanacak.");
      setRating(0);
      setComment("");
      router.refresh();
    } catch (err) {
      setError(err instanceof ClientApiError ? err.message : "Değerlendirme gönderilemedi");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form className="review-form-box" onSubmit={handleSubmit}>
      <div style={{ fontWeight: 600, fontSize: "0.85rem", marginBottom: "0.5rem" }}>Değerlendirmenizi Yazın</div>
      <div className="star-rating-input">
        {[1, 2, 3, 4, 5].map((s) => (
          <button
            key={s}
            type="button"
            aria-label={`${s} yıldız`}
            onClick={() => setRating(s)}
            onMouseEnter={() => setHoverRating(s)}
            onMouseLeave={() => setHoverRating(0)}
            style={{ color: s <= (hoverRating || rating) ? "var(--color-gold)" : "var(--color-border)" }}
          >
            <i className="fas fa-star" />
          </button>
        ))}
      </div>
      <label className="review-upload">Fotoğraf ekle · JPEG, PNG veya WebP, en fazla 5 MB
        <input type="file" disabled={loading} ref={input} accept="image/jpeg,image/png,image/webp" onChange={event=>{
          const file=event.target.files?.[0];
          if(!file) return;
          setError(null);
          if(file.size>5242880 || !["image/jpeg","image/png","image/webp"].includes(file.type)){
            clearPhoto();setError("En fazla 5 MB JPEG, PNG veya WebP fotoğraf seçin.");return;
          }
          setPhoto(file);
        }}/>
      </label>
      {preview && <div><ReviewPhoto src={preview}/><button className="btn btn-sm" type="button" disabled={loading} onClick={clearPhoto}>Fotoğrafı kaldır</button></div>}
      <textarea
        className="form-control"
        placeholder="Ürün hakkındaki düşünceleriniz..."
        rows={3}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
      />
      <p style={{ fontSize: "0.72rem", color: "var(--color-text-light)", margin: "0.4rem 0" }}>
        Yorumunuz incelendikten sonra yayınlanır. Hakaret, reklam, iletişim bilgisi içeren veya ürünle ilgisiz yorumlar yayınlanmaz.
      </p>
      {error && <p className="error-text" role="alert">{error}</p>}
      {message && <p style={{ fontSize: "0.85rem", color: "var(--color-success)" }}>{message}</p>}
      <button className="btn btn-sm" type="submit" disabled={loading}>
        {loading ? "Gönderiliyor..." : error && photo ? "Tekrar Dene" : "Değerlendirmeyi Gönder"}
      </button>
    </form>
  );
}
