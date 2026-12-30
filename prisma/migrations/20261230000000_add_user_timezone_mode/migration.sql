-- Track whether User.timezone auto-follows the active desktop browser or is
-- manually pinned by the user (BL-TIMEZONE-UNIFY-V1).
ALTER TABLE "User" ADD COLUMN "timezoneMode" TEXT NOT NULL DEFAULT 'auto';
