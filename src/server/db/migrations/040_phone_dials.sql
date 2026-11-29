-- Calling from the computer (Twilio, or the fake phone before Twilio is set up). One row per dial you place from the
-- Calling screen. A dial is joined to its call (call_id) when you save the outcome, so a call can hold several dials
-- (you redialed before saving). Call only places the call: nothing here limits how often or when you dial. Ring and talk time come from
-- the browser as the call goes, then from Twilio's own record of the call once it's in (record_json, confirmed_by).
CREATE TABLE phone_dial (
  id                TEXT PRIMARY KEY,
  lead_id           TEXT NOT NULL REFERENCES lead(id),
  call_id           TEXT REFERENCES call(id),
  provider          TEXT NOT NULL CHECK (provider IN ('twilio','fake')),
  provider_call_id  TEXT,
  idempotency_key   TEXT NOT NULL UNIQUE,
  to_e164           TEXT NOT NULL,
  from_number_id    TEXT REFERENCES caller_number(id),
  from_e164         TEXT,
  requested_at      TEXT NOT NULL,
  state             TEXT NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','ringing','answered','ended','failed')),
  answered_at       TEXT,
  ended_at          TEXT,
  ring_seconds      INTEGER,
  talk_seconds      INTEGER,
  hangup_cause      TEXT,
  error             TEXT,
  confirmed_by      TEXT NOT NULL DEFAULT 'client' CHECK (confirmed_by IN ('client','provider')),
  record_json       TEXT,
  record_checked_at TEXT,
  record_tries      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX phone_dial_lead ON phone_dial(lead_id, requested_at);
CREATE INDEX phone_dial_call ON phone_dial(call_id);
CREATE INDEX phone_dial_open ON phone_dial(state) WHERE state IN ('requested','ringing','answered');
