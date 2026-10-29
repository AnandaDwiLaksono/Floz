-- Run through Drizzle's transactional migrator with authentication writes paused.
LOCK TABLE "accounts" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "accounts" GROUP BY "provider_id", "account_id" HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'accounts provider_id/account_id collision detected; migration stopped';
  END IF;
END $$;
--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_provider_id_account_id_unique" UNIQUE("provider_id", "account_id");
--> statement-breakpoint
ALTER TABLE "accounts" ALTER COLUMN "issuer" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "accounts" DROP CONSTRAINT "accounts_issuer_account_id_unique";
