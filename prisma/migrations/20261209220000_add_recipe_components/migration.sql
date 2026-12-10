-- Add the modular recipe payload without changing or rewriting legacy recipe rows.
-- Existing recipes with NULL components continue to use the legacy columns.
ALTER TABLE "Recipe" ADD COLUMN IF NOT EXISTS "components" JSONB;
