import {notFound} from "next/navigation";
import Link from "next/link";
import {apiFetchJson} from "@/lib/api";
import type {Selection} from "@/components/community";
import ProductCard from "@/components/product-card";
import MemberActions from "@/components/member-actions";
export default async function Page({params}:{params:Promise<{id:string}>}){
  const {id}=await params;
  if(!/^[1-9]\d{0,8}$/.test(id))notFound();
  const [row]=await apiFetchJson<Selection[]>("/community?collection="+id);
  if(!row)notFound();
  const loggedIn=await apiFetchJson("/auth/me").catch(()=>null);
  return <main className="container-hero member-discovery">
    <Link href="/koleksiyonlar">Koleksiyonlar</Link>
    <h1>{row.title}</h1>
    {row.mine?<Link href="/hesabim/koleksiyonlarim">Düzenle</Link>:loggedIn?<MemberActions save={{id:row.id,saved:row.saved}}/>:<Link href={"/giris?next=/koleksiyonlar/uye/"+id}>Kaydetmek için giriş yap</Link>}
    <section className="product-grid">{row.products.map(product=><ProductCard key={product.id} product={product}/>)}</section>
  </main>
}
