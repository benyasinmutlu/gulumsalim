import {apiFetchJson} from "@/lib/api";
import MemberActions from "@/components/member-actions";
import Community from "@/components/community";
import type {ComponentProps} from "react";
export default async function Page(){
  const rows=await apiFetchJson<ComponentProps<typeof MemberActions>["initial"]>("/my/collections").catch(()=>null);
  return <><h1>Koleksiyonlarım</h1>{rows?<MemberActions initial={rows}/>:<p role="alert">Koleksiyonlar yüklenemedi.</p>}<Community saved/></>;
}
