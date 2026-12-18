import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Secrets } from '../../src/server/ai/settings.js';

describe('Secrets', () => {
  it('keeps the keys it read when a read fails for a moment, and forgets them only when the file is gone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secrets-'));
    const s = Secrets.inDataDir(dir);
    expect(s.get('twilio_account_sid')).toBeNull();
    s.set('twilio_account_sid', 'AC1');
    s.set('twilio_api_key_sid', 'SK1');
    expect(s.get('twilio_account_sid')).toBe('AC1');
    // A read that fails (here: the file half-written) still gives the keys, and saving another key doesn't wipe them.
    const file = path.join(dir, 'secrets.json');
    fs.writeFileSync(file, '{"twilio_acc');
    expect(s.get('twilio_account_sid')).toBe('AC1');
    s.set('twilio_api_key_secret', 'x');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ twilio_account_sid: 'AC1', twilio_api_key_sid: 'SK1', twilio_api_key_secret: 'x' });
    fs.rmSync(file);
    expect(s.get('twilio_account_sid')).toBeNull();
  });
});
