import {it,expect} from "vitest";
import {createHmac} from "node:crypto";
import {verifiedNotification} from "./iyzico-webhook";
it("accepts HPP V3 only with the matching signed fields",()=>{
  const data={iyziEventType:"CHECKOUT_FORM_AUTH",iyziPaymentId:52,token:"demo",paymentConversationId:"order",status:"SUCCESS"};
  const sig=createHmac("sha256","test").update("testCHECKOUT_FORM_AUTH52demoorderSUCCESS").digest("hex");
  expect(verifiedNotification(data,sig,"test")?.iyziPaymentId).toBe("52");
  for(const change of [{status:"FAILURE"},{token:"other"},{paymentConversationId:"changed"},{iyziPaymentId:53}]){
    expect(verifiedNotification({...data,...change},sig,"test")).toBeNull();
  }
  expect(verifiedNotification(data,undefined,"test")).toBeNull();
});
