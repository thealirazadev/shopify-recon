-- Expiring offline access tokens come with a refresh token that the session
-- storage adapter saves next to the access token.

-- AlterTable
ALTER TABLE "Session" ADD COLUMN "refreshToken" TEXT;
ALTER TABLE "Session" ADD COLUMN "refreshTokenExpires" DATETIME;
