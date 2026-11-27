CREATE TABLE "accounting_external_refs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "accounting_external_refs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"provider" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" bigint NOT NULL,
	"document_kind" text DEFAULT 'record' NOT NULL,
	"external_id" text NOT NULL,
	"external_number" text,
	"outbox_event_id" bigint,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_accounting_ref_entity" UNIQUE("provider","entity_type","entity_id","document_kind"),
	CONSTRAINT "uq_accounting_ref_external" UNIQUE("provider","document_kind","external_id"),
	CONSTRAINT "accounting_ref_non_empty_check" CHECK (length("accounting_external_refs"."provider") > 0 AND length("accounting_external_refs"."entity_type") > 0 AND length("accounting_external_refs"."document_kind") > 0 AND length("accounting_external_refs"."external_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "accounting_outbox" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "accounting_outbox_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"event_type" text NOT NULL,
	"aggregate_type" text NOT NULL,
	"aggregate_id" bigint NOT NULL,
	"order_id" bigint,
	"vendor_id" bigint,
	"idempotency_key" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"claim_token" text,
	"lease_expires_at" timestamp (3) with time zone,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"reviewed_at" timestamp (3) with time zone,
	"reviewed_by" bigint,
	"review_note" text,
	"processed_at" timestamp (3) with time zone,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_accounting_outbox_idempotency_key" UNIQUE("idempotency_key"),
	CONSTRAINT "accounting_outbox_event_type_check" CHECK ("accounting_outbox"."event_type" IN ('order.paid', 'order_item.cancelled_after_payment', 'order_item.delivered', 'refund.completed', 'payout.paid', 'payment.orphaned')),
	CONSTRAINT "accounting_outbox_aggregate_type_check" CHECK ("accounting_outbox"."aggregate_type" IN ('order', 'order_item', 'refund', 'payout')),
	CONSTRAINT "accounting_outbox_status_check" CHECK ("accounting_outbox"."status" IN ('pending', 'processing', 'done', 'failed', 'unknown_outcome', 'needs_review', 'skipped')),
	CONSTRAINT "accounting_outbox_attempts_check" CHECK ("accounting_outbox"."attempts" >= 0),
	CONSTRAINT "accounting_outbox_idempotency_key_check" CHECK (length("accounting_outbox"."idempotency_key") BETWEEN 1 AND 200)
);
--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "paid_amount" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "delivered_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "order_items" ADD COLUMN "cancelled_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "order_refunds" ADD COLUMN "source" text DEFAULT 'customer' NOT NULL;--> statement-breakpoint
ALTER TABLE "order_refunds" ADD COLUMN "refunded_amount" numeric(10, 2);--> statement-breakpoint
ALTER TABLE "order_refunds" ADD COLUMN "provider_refund_ref" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "paid_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "accounting_external_refs" ADD CONSTRAINT "accounting_external_refs_outbox_event_id_accounting_outbox_id_fk" FOREIGN KEY ("outbox_event_id") REFERENCES "public"."accounting_outbox"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "accounting_outbox" ADD CONSTRAINT "accounting_outbox_reviewed_by_admin_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."admin_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_accounting_refs_outbox_event" ON "accounting_external_refs" USING btree ("outbox_event_id");--> statement-breakpoint
CREATE INDEX "idx_accounting_outbox_due" ON "accounting_outbox" USING btree ("status","next_attempt_at") WHERE "accounting_outbox"."status" IN ('pending', 'processing', 'unknown_outcome');--> statement-breakpoint
CREATE INDEX "idx_accounting_outbox_order_queue" ON "accounting_outbox" USING btree ("order_id","id") WHERE "accounting_outbox"."order_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_accounting_outbox_aggregate" ON "accounting_outbox" USING btree ("aggregate_type","aggregate_id","id");--> statement-breakpoint
CREATE INDEX "idx_accounting_outbox_event_status" ON "accounting_outbox" USING btree ("event_type","status","created_at");--> statement-breakpoint
ALTER TABLE "order_refunds" ADD CONSTRAINT "order_refund_source_check" CHECK ("order_refunds"."source" IN ('customer', 'vendor_cancel', 'admin'));--> statement-breakpoint
ALTER TABLE "order_refunds" ADD CONSTRAINT "order_refund_amount_check" CHECK ("order_refunds"."refunded_amount" IS NULL OR "order_refunds"."refunded_amount" > 0);