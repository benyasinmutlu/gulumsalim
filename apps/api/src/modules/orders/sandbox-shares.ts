import {z} from "zod";
import {calculateEarning,earningGrossBase} from "../vendors/earnings";
import {toKurus} from "../accounting/accounting-money";

type Line = {vendorId:number;paymentItemRef:string|null;total:string;campaignDiscount:string|null;commissionRate:string|null};
export function sandboxShares(raw:string,items:Line[],paid:string) {
  const keys=z.record(z.string().regex(/^[1-9]\d*$/),z.string().trim().min(1).max(256)).parse(JSON.parse(raw));
  const shares=new Map<string,{subMerchantKey:string;subMerchantPrice:string}>();
  let sum=0n;
  for(const item of items) {
    const key=keys[String(item.vendorId)];
    if(!key||!item.paymentItemRef||shares.has(item.paymentItemRef)||!item.commissionRate)
      throw new Error("Test satıcı eşleştirmesi eksik.");
    const {netAmount}=calculateEarning(earningGrossBase(item.total,item.campaignDiscount),Number(item.commissionRate));
    shares.set(item.paymentItemRef,{subMerchantKey:key,subMerchantPrice:netAmount});
    sum+=toKurus(netAmount)!;
  }
  if(!shares.size||sum>(toKurus(paid)??-1n))throw new Error("Satıcı payları ödeme tutarıyla uyumsuz.");
  return shares;
}
