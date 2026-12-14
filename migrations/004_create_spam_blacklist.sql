-- Spam blacklist: durable backup of blacklist.json
-- Local file is the source of truth; this table is a best-effort mirror
-- so the blacklist survives machine loss and is queryable.

CREATE TABLE IF NOT EXISTS spam_blacklist (
  key TEXT PRIMARY KEY,                 -- digits-only phone (preferred) or LID
  phone TEXT,                           -- digits-only phone number, if known
  lid TEXT,                             -- digits-only WhatsApp LID, if known
  jids JSONB DEFAULT '[]'::jsonb,       -- all raw JID forms observed
  sources JSONB DEFAULT '[]'::jsonb,    -- spam_removal | group_link_violation | join_request_rejected | blacklist_rejoin | historical_log | manual
  reasons JSONB DEFAULT '[]'::jsonb,
  evidence TEXT,                        -- offending message preview
  risk_score INTEGER DEFAULT 0,
  prefix_flags JSONB DEFAULT '[]'::jsonb, -- hot prefix clusters this number belongs to
  rejoin_attempts INTEGER DEFAULT 0,
  enforcement JSONB DEFAULT '[]'::jsonb,  -- removal/rejection/block history
  added_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_spam_blacklist_phone ON spam_blacklist(phone);
CREATE INDEX IF NOT EXISTS idx_spam_blacklist_risk ON spam_blacklist(risk_score DESC);

COMMENT ON TABLE spam_blacklist IS 'Cross-group WhatsApp spam blacklist. Users here are removed from every monitored group and rejected at join. Mirror of blacklist.json maintained by src/blacklist.ts.';
