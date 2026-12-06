-- Calls to your Twilio numbers (someone calling back), read from Twilio every minute (domain/callsIn.ts): answered
-- here, missed, or missed with a voicemail. The voicemail's audio stays on Twilio (recording_id) and is played through
-- the CRM. The lead is whichever has the caller's number (the lead_number view), worked out when read, not stored.
CREATE TABLE call_in (
  id                TEXT PRIMARY KEY,
  provider_call_id  TEXT NOT NULL UNIQUE,
  from_e164         TEXT NOT NULL,
  to_e164           TEXT,
  started_at        TEXT NOT NULL,
  ended_at          TEXT,
  result            TEXT NOT NULL CHECK (result IN ('answered','missed','voicemail')),
  talk_seconds      INTEGER,
  recording_id      TEXT,
  voicemail_seconds INTEGER,
  transcript        TEXT,
  seen_at           TEXT,
  found_at          TEXT NOT NULL
);
CREATE INDEX call_in_from ON call_in(from_e164, started_at);
CREATE INDEX call_in_started ON call_in(started_at);
