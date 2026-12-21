ALTER TABLE "product_images" ADD COLUMN "variant_color" text;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "barcode" text;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "supplier_stock_code" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "trendyol_model_code" text;