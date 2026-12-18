-- Calls recorded on this computer (Settings → Calling, "Record calls", once you tick the consent box). The browser
-- records both sides from when the lead answers and sends the file here; it's kept in the data folder's recordings/
-- (recording_file is its name there), never on Twilio. The AI on this computer writes it out (transcript).
ALTER TABLE phone_dial ADD COLUMN recording_file TEXT;
ALTER TABLE phone_dial ADD COLUMN recording_seconds INTEGER;
ALTER TABLE phone_dial ADD COLUMN transcript TEXT;
