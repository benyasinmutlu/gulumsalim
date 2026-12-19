"use client";
import {useState} from "react";
import {useRouter} from "next/navigation";
import Link from "next/link";
import {fetchJson,mutateJson,ClientApiError} from "@/lib/client-api";

type Collection={id:number;title:string;visibility:"PRIVATE"|"PUBLIC";items:{id:number;name:string}[]};
export default function MemberActions({initial,productId,save}:{initial?:Collection[];productId?:number;save?:{id:number;saved:boolean}}){
  const router=useRouter();
  const [rows,setRows]=useState(initial);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  const [editing,setEditing]=useState<Collection>();
  const [title,setTitle]=useState("");
  const [visible,setVisible]=useState(false);
  const [expanded,setExpanded]=useState(!productId);
  async function run(path?:string,method:"POST"|"PATCH"|"DELETE"="POST",body?:unknown){
    if(busy)return;
    setBusy(true);setMessage("");
    try{
      if(path)await mutateJson(path,method,body);
      if(!save)setRows(await fetchJson<Collection[]>("/my/collections"));
      if(path){
        setMessage("Değişiklik kaydedildi.");
        setTitle("");setVisible(false);setEditing(undefined);
        router.refresh();
      }
    }catch(e){setMessage(e instanceof ClientApiError?e.message:"İşlem tamamlanamadı. Tekrar deneyin.");}
    finally{setBusy(false);}
  }
  if(save)return <div><button type="button" className="btn btn-secondary" disabled={busy} aria-pressed={save.saved}
    onClick={()=>run("/community/"+save.id+"/save",save.saved?"DELETE":"POST")}>{save.saved?"Kaydedilenlerden çıkar":"Koleksiyonu kaydet"}</button>
    <span role="status">{message}</span></div>;
  return <div className="member-editor">
    {productId&&<button type="button" aria-expanded={expanded} onClick={()=>{if(!expanded)void run();setExpanded(!expanded)}}>Koleksiyona ekle</button>}
    {expanded&&<>
      <form onSubmit={e=>{e.preventDefault();void run(editing?"/my/collections/"+editing.id:"/my/collections",editing?"PATCH":"POST",{title,visibility:visible?"PUBLIC":"PRIVATE"})}}>
        <label>Koleksiyon adı<input className="form-control" required maxLength={64} value={title} onChange={e=>setTitle(e.target.value)}/></label>
        <label><input type="checkbox" checked={visible} onChange={e=>setVisible(e.target.checked)}/> Adı ve ürünleri herkese göster</label>
        <button type="submit" disabled={busy||!title.trim()}>{editing?"Güncelle":"Koleksiyon oluştur"}</button>
        {editing&&<button type="button" onClick={()=>{setEditing(undefined);setTitle("");setVisible(false)}}>Vazgeç</button>}
      </form>
      <p role="status">{busy?"İşleniyor…":message}</p>
      {rows?.length===0&&<p>Yeni koleksiyonunu oluşturup ürün sayfasından ürün ekleyebilirsin.</p>}
      {rows?.map(row=>{
        const added=row.items.some(item=>item.id===productId);
        const path="/my/collections/"+row.id;
        return <article key={row.id}><strong>{row.title}</strong> · {row.visibility==="PRIVATE"?"Özel":"Herkese açık"}
        {productId?<button type="button" disabled={busy} onClick={()=>run(path+"/items/"+productId,added?"DELETE":"POST")}>{added?"Ürünü çıkar":"Ürünü ekle"}</button>:<>
          <div><button disabled={busy} onClick={()=>{setEditing(row);setTitle(row.title);setVisible(row.visibility==="PUBLIC");document.querySelector<HTMLInputElement>(".member-editor input")?.focus()}}>Düzenle</button>
          <button disabled={busy} onClick={()=>{if(confirm("Koleksiyon silinsin mi?"))void run(path,"DELETE")}}>Sil</button>
          {row.visibility==="PUBLIC"&&row.items.length>0&&<Link href={"/koleksiyonlar/uye/"+row.id}>Koleksiyona git</Link>}</div>
          {row.items.map(item=><div key={item.id}>{item.name} <button disabled={busy} onClick={()=>run(path+"/items/"+item.id,"DELETE")}>Çıkar</button></div>)}
        </>}</article>
      })}
    </>}
  </div>;
}
