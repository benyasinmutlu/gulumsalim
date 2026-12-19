import Link from "next/link";
import {apiFetchJson} from "@/lib/api";
import type {ProductListItem} from "@/lib/types";
import StorefrontProductImage from "./storefront-product-image";
export type Selection={id:number;title:string;count:number;products:ProductListItem[];saves:number;saved:boolean;mine:boolean};
export default async function Community({product,saved}:{product?:number;saved?:boolean}){
  const rows=await apiFetchJson<Selection[]>("/community"+(product?"?product="+product:saved?"?saved=1":"")).catch(()=>null);
  if(!rows?.length)return saved?<p>{rows?"Henüz koleksiyon kaydetmediniz.":"Kaydedilen koleksiyonlar yüklenemedi."}</p>:null;
  return <section className="container-hero member-discovery"><h2>{saved?"Kaydettiklerim":"Üyelerin seçkileri"}</h2>
    <div>{rows.map(r=><Link key={r.id} href={"/koleksiyonlar/uye/"+r.id}>
      <div>{r.products.map(p=><StorefrontProductImage key={p.id} src={p.primaryImageUrl??""} alt={p.name} loading="lazy"/>)}</div>
      <strong>{r.title}</strong><small>{r.count} ürün{r.saves>0?" · "+r.saves+" kayıt":""}</small>
    </Link>)}</div></section>;
}
