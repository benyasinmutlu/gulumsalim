-- Seller finance fixes (codex/fix-vendor-store-20261222).
-- 1) A rejected payout no longer locks the seller out of its 15-day period:
--    the (vendor_id, period_key) uniqueness now covers only live payouts
--    (pending / paid). Same index name, so the API keeps mapping violations of
--    uniq_vendor_payout_period to "period already has a payout". The old full
--    index was stricter, so building the partial one cannot fail on live data.
-- 2) IBANs stored before input normalization (spaces, lower case) are
--    normalized in place, exactly like lib/iban.ts normalizeIban (strip
--    JavaScript \s whitespace, upper-case) - but only when the result is a
--    well-formed Turkish IBAN (TR + 24 digits). Anything else is left untouched
--    for the seller/admin to correct. bank_account_changed_at is not touched,
--    so no payout cooling-off is triggered.
-- Idempotent: safe to re-run.
DROP INDEX IF EXISTS "uniq_vendor_payout_period";--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uniq_vendor_payout_period" ON "vendor_payouts" USING btree ("vendor_id","period_key") WHERE "vendor_payouts"."status" <> 'rejected';--> statement-breakpoint
WITH "normalized" AS (
	SELECT
		"id",
		upper(regexp_replace(
			"bank_iban",
			'[[:space:]' || chr(160) || chr(5760) || chr(8192) || '-' || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279) || ']',
			'',
			'g'
		)) AS "iban"
	FROM "vendors"
	WHERE "bank_iban" IS NOT NULL
)
UPDATE "vendors"
SET "bank_iban" = "normalized"."iban"
FROM "normalized"
WHERE "vendors"."id" = "normalized"."id"
	AND "vendors"."bank_iban" <> "normalized"."iban"
	AND "normalized"."iban" ~ '^TR[0-9]{24}$';
