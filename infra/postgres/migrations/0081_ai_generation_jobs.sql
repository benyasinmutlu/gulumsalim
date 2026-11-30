CREATE TABLE "ai_generation_jobs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ai_generation_jobs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"vendor_id" bigint NOT NULL,
	"product_id" bigint,
	"kind" text DEFAULT 'product_video' NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"fal_request_id" text,
	"status_url" text,
	"response_url" text,
	"source_image_url" text NOT NULL,
	"prompt" text,
	"input_summary" jsonb,
	"output_url" text,
	"duration_seconds" integer NOT NULL,
	"price_usd_per_second" numeric(10, 6) NOT NULL,
	"cost_usd" numeric(12, 6) NOT NULL,
	"fx_rate" numeric(12, 4) NOT NULL,
	"fx_source" text NOT NULL,
	"cost_try" numeric(12, 2) NOT NULL,
	"markup" numeric(6, 4) NOT NULL,
	"estimated_charge_try" numeric(12, 2) NOT NULL,
	"charge_try" numeric(12, 2),
	"poll_attempts" integer DEFAULT 0 NOT NULL,
	"next_poll_at" timestamp (3) with time zone,
	"error" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp (3) with time zone,
	"completed_at" timestamp (3) with time zone,
	"attached_at" timestamp (3) with time zone,
	CONSTRAINT "ai_jobs_fal_request_unique" UNIQUE("fal_request_id"),
	CONSTRAINT "ai_jobs_status_check" CHECK ("ai_generation_jobs"."status" IN ('pending', 'submitted', 'running', 'succeeded', 'failed', 'cancelled')),
	CONSTRAINT "ai_jobs_kind_check" CHECK ("ai_generation_jobs"."kind" IN ('product_video')),
	CONSTRAINT "ai_jobs_money_check" CHECK ("ai_generation_jobs"."cost_usd" >= 0 AND "ai_generation_jobs"."cost_try" >= 0 AND "ai_generation_jobs"."estimated_charge_try" >= 0 AND ("ai_generation_jobs"."charge_try" IS NULL OR "ai_generation_jobs"."charge_try" >= 0) AND "ai_generation_jobs"."markup" >= 1),
	CONSTRAINT "ai_jobs_charge_success_check" CHECK (("ai_generation_jobs"."status" = 'succeeded') = ("ai_generation_jobs"."charge_try" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_event_type_check";--> statement-breakpoint
ALTER TABLE "accounting_outbox" DROP CONSTRAINT "accounting_outbox_aggregate_type_check";--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN "video_ai_generated" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_generation_jobs" ADD CONSTRAINT "ai_generation_jobs_vendor_id_vendors_id_fk" FOREIGN KEY ("vendor_id") REFERENCES "public"."vendors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_generation_jobs" ADD CONSTRAINT "ai_generation_jobs_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_jobs_vendor_created" ON "ai_generation_jobs" USING btree ("vendor_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_jobs_status_poll" ON "ai_generation_jobs" USING btree ("status","next_poll_at");--> statement-breakpoint
CREATE INDEX "idx_ai_jobs_product" ON "ai_generation_jobs" USING btree ("product_id");--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_event_type_check" CHECK ("accounting_outbox"."event_type" IN ('order.paid', 'order_item.cancelled_after_payment', 'order_item.delivered', 'refund.completed', 'payout.paid', 'payment.orphaned', 'vendor_adjustment.recorded', 'vendor_adjustment.reversed', 'ai_usage.charged'));--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_aggregate_type_check" CHECK ("accounting_outbox"."aggregate_type" IN ('order', 'order_item', 'refund', 'payout', 'vendor_adjustment', 'ai_generation_job'));