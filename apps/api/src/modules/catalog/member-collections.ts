import type { FastifyPluginAsync } from "fastify";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { findProductsByIds } from "./catalog.repository";
import { attachProductBadges } from "./product-badges";

const id = z.coerce.number().int().positive().max(2147483647);
const draft = z.object({
  title:z.string().trim().min(1).max(64),
  visibility:z.enum(["PRIVATE","PUBLIC"]),
}).strict();
const missing = {error:{ message:"Koleksiyon veya ürün bulunamadı." }};
export const memberCollections:FastifyPluginAsync = async app=>{
  const auth = {preHandler:[app.requireCustomer,app.csrfProtection]};
  app.get("/my/collections",{preHandler:app.requireCustomer},async(req,reply)=>{
    const {rows}=await db.execute(sql`SELECT c.id,title,visibility,
      coalesce(json_agg(json_build_object('id',p.id,'name',p.name) ORDER BY p.id)
      FILTER(WHERE p.id IS NOT NULL),'[]') AS items FROM member_collections c
      LEFT JOIN member_collection_items i ON i.collection_id=c.id
      LEFT JOIN products p ON p.id=i.product_id AND p.status='active'
      WHERE c.customer_id=${req.session.customerId!} GROUP BY c.id ORDER BY c.updated_at DESC,c.id DESC`);
    return reply.header("Cache-Control","private, no-store").send(rows);
  });
  app.post("/my/collections",auth,async(req,reply)=>{
    const {title,visibility}=draft.parse(req.body);
    const owner=req.session.customerId!;
    const row=await db.transaction(async tx=>{
      await tx.execute(sql`SELECT id FROM customers WHERE id=${owner} FOR UPDATE`);
      const result=await tx.execute(sql`INSERT INTO member_collections(customer_id,title,visibility)
        SELECT ${owner},${title},${visibility} WHERE (SELECT count(*) FROM member_collections WHERE customer_id=${owner})<30
        ON CONFLICT DO NOTHING RETURNING id`);
      return result.rows[0];
    });
    return row??reply.code(409).send({error:{message:"Bu ad kullanımda veya 30 koleksiyon sınırına ulaştınız."}});
  });
  app.patch("/my/collections/:id",auth,async(req,reply)=>{
    const key=z.object({id}).parse(req.params).id;
    const {title,visibility}=draft.parse(req.body);
    try {
      const row=await db.transaction(async tx=>{
        const updated=await tx.execute(sql`UPDATE member_collections SET title=${title},visibility=${visibility},updated_at=now()
          WHERE id=${key} AND customer_id=${req.session.customerId!} RETURNING id`);
        if(updated.rowCount && visibility==="PRIVATE") await tx.execute(sql`DELETE FROM member_collection_saves WHERE collection_id=${key}`);
        return updated.rows[0];
      });
      return row??reply.code(404).send(missing);
    } catch(e) {
      if((e as {cause?:{code?:string}}).cause?.code==="23505")return reply.code(409).send({error:{message:"Koleksiyon adı kullanımda."}});
      throw e;
    }
  });
  app.delete("/my/collections/:id",auth,async(req,reply)=>{
    const key=z.object({id}).parse(req.params).id;
    const deleted=await db.execute(sql`DELETE FROM member_collections WHERE id=${key} AND customer_id=${req.session.customerId!}`);
    return deleted.rowCount?{ok:true}:reply.code(404).send(missing);
  });
  for(const method of ["POST","DELETE"] as const) {
    app.route({method,url:"/my/collections/:id/items/:product",...auth,handler:async(req,reply)=>{
      const {id:key,product}=z.object({id,product:id}).parse(req.params);
      const result=await db.transaction(async tx=>{
        const owned=await tx.execute(sql`SELECT id FROM member_collections WHERE id=${key} AND customer_id=${req.session.customerId!} FOR UPDATE`);
        if(!owned.rowCount)return false;
        const changed=method==="POST"
          ? await tx.execute(sql`INSERT INTO member_collection_items(collection_id,product_id)
            SELECT ${key},p.id FROM products p JOIN vendors v ON v.id=p.vendor_id
            WHERE p.id=${product} AND p.status='active' AND v.status='active'
              AND (SELECT count(*) FROM member_collection_items WHERE collection_id=${key})<40 ON CONFLICT DO NOTHING`)
          : await tx.execute(sql`DELETE FROM member_collection_items WHERE collection_id=${key} AND product_id=${product}`);
        if(changed.rowCount)await tx.execute(sql`UPDATE member_collections SET updated_at=now() WHERE id=${key}`);
        return !!changed.rowCount;
      });
      return result?{ok:true}:reply.code(409).send({error:{message:"Seçim değişmedi. Ürünü ve 40 ürün sınırını kontrol edin."}});
    }});
    app.route({method,url:"/community/:id/save",...auth,handler:async(req,reply)=>{
      const key=z.object({id}).parse(req.params).id;
      const owner=req.session.customerId!;
      const result=await db.transaction(async tx=>{
        const visible=await tx.execute(sql`SELECT id FROM member_collections WHERE id=${key} AND visibility='PUBLIC' AND customer_id<>${owner} FOR SHARE`);
        if(!visible.rowCount)return false;
        if(method==="POST")await tx.execute(sql`INSERT INTO member_collection_saves VALUES(${key},${owner}) ON CONFLICT DO NOTHING`);
        else await tx.execute(sql`DELETE FROM member_collection_saves WHERE collection_id=${key} AND customer_id=${owner}`);
        return true;
      });
      return result?{ok:true}:reply.code(404).send(missing);
    }});
  }
  app.get("/community",async(req,reply)=>{
    const {product,collection,saved}=z.object({product:id.optional(),collection:id.optional(),saved:z.literal("1").optional()}).strict().parse(req.query);
    const customer=req.session.customerId??null;
    const {rows}=await db.execute<{id:number;title:string;ids:number[];saves:number;saved:boolean;mine:boolean}>(sql`
      WITH ranked AS (
        SELECT c.id,c.title,c.updated_at,coalesce(c.customer_id=${customer},false) AS mine,
          ARRAY_AGG(p.id::int ORDER BY p.id) AS ids,
          COUNT(DISTINCT p.category_id) AS categories,
          (SELECT count(*)::int FROM member_collection_saves WHERE collection_id=c.id) AS saves,
          EXISTS(SELECT 1 FROM member_collection_saves WHERE collection_id=c.id AND customer_id=${customer}) AS saved
        FROM member_collections c JOIN member_collection_items i ON c.id=i.collection_id
        JOIN products p ON p.id=i.product_id JOIN vendors v ON v.id=p.vendor_id
        WHERE c.visibility='PUBLIC' AND p.status='active' AND v.status='active'
        ${collection?sql`AND c.id=${collection}`:sql``}
        GROUP BY c.id)
      SELECT id,title,ids,saves,saved,mine FROM ranked
      WHERE true ${product?sql`AND ${product}=ANY(ids)`:sql``} ${saved?sql`AND saved`:sql``}
      ORDER BY (least(cardinality(ids),12)+2*ln(1+saves)+least(categories,3)+
        3*exp(-greatest(0,extract(epoch FROM now()-updated_at))/2592000)) DESC,id DESC LIMIT 6`);
    const ids=rows.flatMap(row=>collection?row.ids:row.ids.slice(0,3));
    const products=await attachProductBadges(await findProductsByIds([...new Set(ids)]));
    const byId=new Map(products.map(p=>[p.id,p]));
    return reply.header("Cache-Control","private, no-store").send(rows.map(({ids,...r})=>({
      ...r,count:ids.length,products:ids.map(i=>byId.get(i)).filter(Boolean).slice(0,collection?40:3),
    })));
  });
};
