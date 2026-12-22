-- Apply this hotfix after 0090 and before the reserved 0091–0099 branch migrations.
ALTER TABLE "product_images" ADD COLUMN "marketplace_variant_color" text;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "barcode" text;--> statement-breakpoint
ALTER TABLE "product_variants" ADD COLUMN "supplier_stock_code" text;--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "trendyol_model_code" text;--> statement-breakpoint
CREATE TABLE "marketplace_media_batches" (
	"id" text PRIMARY KEY NOT NULL,
	"vendor_id" bigint NOT NULL,
	"object_urls" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_marketplace_media_batches_created" ON "marketplace_media_batches" USING btree ("created_at");