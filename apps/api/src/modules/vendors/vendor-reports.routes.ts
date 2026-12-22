import { FastifyPluginAsync } from "fastify";
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { orderItems, orders, products, vendorEarnings } from "../../db/schema/index";
import { earningNotRefunded } from "./vendor-finance.repository";
import { countedVendorSale, istanbulMonthStart, istanbulMonthsAgoStart, saleAtSql, saleMonthIstanbulSql } from "./vendor-sales-metrics";

const REPORT_MONTHS = 6;

const vendorReportsRoutes: FastifyPluginAsync = async (app) => {
  // vendor/reports.php'nin karşılığı: genel özet stat kartları + son 6 ay
  // ciro grafiği (eski 14-günlük tablo yerine boot.php'deki gerçek rapor).
  // Satış tanımı panel Genel Bakış ile aynı (bkz. vendor-sales-metrics.ts):
  // eskiden yalnız orders.status'a bakılıyordu; ödenmemiş/terk edilmiş
  // siparişler ve iptal/iade edilen kalemler ciroya ve adede giriyordu.
  app.get("/vendor/reports", { preHandler: app.requireVendor }, async (request, reply) => {
    const vendorId = request.session.vendorId!;
    const now = new Date();
    const sale = countedVendorSale(vendorId);

    const [summary] = await db
      .select({
        gross: sql<string>`COALESCE(SUM(${orderItems.total}), 0)`,
        // bkz. mağaza denetimi VU-1: SUM(int)/COUNT bigint döner -> sürücüde string.
        qty: sql<number>`COALESCE(SUM(${orderItems.quantity}), 0)`.mapWith(Number),
        orders: sql<number>`COUNT(DISTINCT ${orderItems.orderId})`.mapWith(Number),
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(sale);

    const [netRow] = await db
      .select({ net: sql<string>`COALESCE(SUM(${vendorEarnings.netAmount}), 0)` })
      .from(vendorEarnings)
      // bkz. mağaza denetimi VU-23: iade edilen kazanç net toplama girmez.
      .innerJoin(orderItems, eq(vendorEarnings.orderItemId, orderItems.id))
      .where(and(eq(vendorEarnings.vendorId, vendorId), earningNotRefunded));

    const [monthRow] = await db
      .select({ total: sql<string>`COALESCE(SUM(${orderItems.total}), 0)` })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      // Bu ay: İstanbul takvim ayı (sunucu/DB saat diliminden bağımsız).
      .where(and(sale, gte(saleAtSql, istanbulMonthStart(now))));

    // Son 6 takvim ayı (bu ay dahil), aylık ciro (grafik için), İstanbul ayına göre.
    const monthlySales = await db
      .select({
        month: saleMonthIstanbulSql,
        total: sql<string>`COALESCE(SUM(${orderItems.total}), 0)`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(and(sale, gte(saleAtSql, istanbulMonthsAgoStart(now, REPORT_MONTHS - 1))))
      .groupBy(saleMonthIstanbulSql)
      .orderBy(saleMonthIstanbulSql);

    // En çok satan 5 ürün (adet bazlı)
    const topProducts = await db
      .select({
        productId: products.id,
        name: products.name,
        totalQuantity: sql<number>`SUM(${orderItems.quantity})`.mapWith(Number),
        totalRevenue: sql<string>`COALESCE(SUM(${orderItems.total}), 0)`,
      })
      .from(orderItems)
      .innerJoin(products, eq(orderItems.productId, products.id))
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(sale)
      .groupBy(products.id, products.name)
      .orderBy(sql`SUM(${orderItems.quantity}) DESC`)
      .limit(5);

    return reply.send({
      totalRevenue: summary?.gross ?? "0",
      netEarnings: netRow?.net ?? "0",
      monthRevenue: monthRow?.total ?? "0",
      totalOrders: summary?.orders ?? 0,
      totalQuantity: summary?.qty ?? 0,
      monthlySales,
      topProducts,
    });
  });
};

export default vendorReportsRoutes;
