-- Owner-set values for the four usage limits (send, share, write, read).
-- One global value per limit, applying to every account. No row: the limit
-- uses its default from wrangler.jsonc. The server only stores integers from
-- 0 to the limit's hard ceiling (src/guardrails.ts) and clamps again on read.
-- Edited only from the owner's /settings page (session + CSRF).

CREATE TABLE limit_overrides (
	name TEXT PRIMARY KEY,       -- 'send' | 'share' | 'write' | 'read'
	value INTEGER NOT NULL CHECK (value >= 0),
	updated_at TEXT NOT NULL     -- ISO 8601 UTC
);
