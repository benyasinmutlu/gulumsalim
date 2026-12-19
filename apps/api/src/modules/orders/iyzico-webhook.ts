import {createHmac,timingSafeEqual} from "node:crypto";
import {z} from "zod";

// iyzico HPP V3. This authenticates the notification only. Retrieve decides payment state.
const notification=z.object({
  iyziEventType:z.literal("CHECKOUT_FORM_AUTH"),
  iyziPaymentId:z.union([z.number().int().positive(),z.string().regex(/^\d{1,24}$/)]).transform(String),
  token:z.string().min(1).max(256),
  paymentConversationId:z.string().min(1).max(128),
  status:z.enum(["SUCCESS","FAILURE"]),
});
export function verifiedNotification(body:unknown,header:unknown,secret:string){
  if(!secret||typeof header!=="string"||!/^[a-f\d]{64}$/i.test(header))return null;
  const parsed=notification.safeParse(body);
  if(!parsed.success)return null;
  const e=parsed.data;
  const expected=createHmac("sha256",secret)
    .update(secret+e.iyziEventType+e.iyziPaymentId+e.token+e.paymentConversationId+e.status)
    .digest();
  return timingSafeEqual(expected,Buffer.from(header,"hex"))?e:null;
}
