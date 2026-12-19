import {expect,it} from "vitest";
import {sandboxShares} from "./sandbox-shares";
it("matches by frozen payment line, accounts for seller discount and blocks missing keys or excess transfers",()=>{
  const item={vendorId:1,paymentItemRef:"a",total:"12.25",campaignDiscount:"1.00",commissionRate:"10.00"};
  const rows=[item,{...item,vendorId:2,paymentItemRef:"b"}];
  const keys='{"1":"a-key","2":"b-key"}';
  expect(sandboxShares(keys,rows,"24.50").get("b")).toEqual({subMerchantKey:"b-key",subMerchantPrice:"10.12"});
  expect(()=>sandboxShares("{}",rows,"24.50")).toThrow();
  expect(()=>sandboxShares(keys,rows,"19.00")).toThrow();
});
