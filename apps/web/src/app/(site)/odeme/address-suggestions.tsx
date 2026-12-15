"use client";
import {useEffect,useState} from "react";

type Option = { id?: number; name:string };
function useOptions(query:string|null) {
  const [list,setList]=useState<Option[]>([]);
  useEffect(()=>{
    const controller=new AbortController();
    setList([]);
    if(query!==null) void fetch("/odeme/adres-secenekleri"+query,{signal:controller.signal})
      .then(r=>r.json()).then(rows=>{if(!controller.signal.aborted && Array.isArray(rows))setList(rows)})
      .catch(()=>{});
    return ()=>controller.abort();
  },[query]);
  return list;
}
function find(rows:Option[],value:string){
  return rows.find(r=>r.name.toLocaleLowerCase("tr")===value.trim().toLocaleLowerCase("tr"))?.id;
}
export default function AddressSuggestions({city,district}:{city:string;district:string}){
  const provinces=useOptions("");
  const provinceId=find(provinces,city);
  const districts=useOptions(provinceId?"?province="+provinceId:null);
  const districtId=find(districts,district);
  const neighborhoods=useOptions(districtId?"?district="+districtId:null);
  return <>{[provinces,districts,neighborhoods].map((rows,i)=>
    <datalist key={i} id={"area-"+i}>{rows.map((row,j)=><option key={j} value={row.name}/>)}</datalist>)}</>;
}
