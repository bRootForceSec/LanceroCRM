import { describe, expect, it } from 'vitest';
import { CallingSettings } from '../../src/shared/callingSettings.js';

describe('dial_method', () => {
  it('reads a saved QR code or KDE Connect dial method as copy', () => {
    expect(CallingSettings.parse({ dial_method: 'qr' }).dial_method).toBe('copy');
    expect(CallingSettings.parse({ dial_method: 'kdeconnect' }).dial_method).toBe('copy');
    expect(CallingSettings.parse({ dial_method: 'computer' }).dial_method).toBe('computer');
    expect(CallingSettings.parse({}).dial_method).toBe('copy');
  });

  it('drops a saved KDE Connect phone', () => {
    const s = CallingSettings.parse({ dial_method: 'kdeconnect', kdeconnect_device: 'abc123' });
    expect(s).not.toHaveProperty('kdeconnect_device');
    expect(s.dial_method).toBe('copy');
  });
});
