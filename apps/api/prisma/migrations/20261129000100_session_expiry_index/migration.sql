-- Supports the periodic removal of expired sessions.
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");
