-- New number (Twilio): a number bought in the CRM keeps Twilio's id (provider_number_id). The number it replaced is
-- retired and released back to Twilio once release_after has passed (14 days, so callbacks still ring), then
-- released_at says when. Clearing release_after keeps the number.
ALTER TABLE caller_number ADD COLUMN release_after TEXT;
ALTER TABLE caller_number ADD COLUMN released_at TEXT;
