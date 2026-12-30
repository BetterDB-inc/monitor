-- Which subscription's lapse turned a license off, so that its next payment can
-- turn exactly those licenses back on. Nullable: licenses that are already
-- inactive stay as they are, because nothing records whether the Stripe webhook
-- or an admin deactivated them.
ALTER TABLE "licenses" ADD COLUMN "suspended_by_subscription_id" TEXT;
