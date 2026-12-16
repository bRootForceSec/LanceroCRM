import { describe, expect, it } from 'vitest';
import { TwilioApi } from '../../src/server/domain/twilio.js';
import { twimlBins } from '../../src/shared/phone.js';

const creds = { account_sid: `AC${'0'.repeat(32)}`, api_key_sid: `SK${'0'.repeat(32)}`, api_key_secret: 'secret' };

describe('your own voicemail greeting', () => {
  it('goes up to Twilio Assets: service, asset, version, build, deployment; the address stays the same', async () => {
    const seen: string[] = [];
    let polls = 0;
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body, text: async () => '' });
    const fetcher = async (url: string, init?: { method?: string; body?: string }) => {
      seen.push(`${init?.method ?? 'GET'} ${url.replace('https://serverless.twilio.com/v1/Services', '')}${init?.body ? ` ${init.body}` : ''}`);
      if (url.endsWith('/Services?PageSize=50')) return ok({ services: [] });
      if (url.endsWith('/Services')) return ok({ sid: 'ZS1' });
      if (url.endsWith('/Assets?PageSize=50')) return ok({ assets: [{ sid: 'ZH1', friendly_name: 'voicemail-greeting' }] });
      if (url.endsWith('/Builds')) return ok({ sid: 'ZB1' });
      if (url.endsWith('/Builds/ZB1/Status')) return ok({ status: polls++ ? 'completed' : 'building' });
      if (url.endsWith('/Environments')) return ok({ environments: [{ sid: 'ZE1', unique_name: 'production', domain_name: 'lancero-crm-1234-production.twil.io' }] });
      if (url.endsWith('/Deployments')) return ok({ sid: 'ZD1' });
      throw new Error(`unexpected ${url}`);
    };
    let uploaded: FormData | null = null;
    const uploader = async (url: string, init: { body: FormData }) => {
      expect(url).toBe('https://serverless-upload.twilio.com/v1/Services/ZS1/Assets/ZH1/Versions');
      uploaded = init.body;
      return { ok: true, status: 201, json: async () => ({ sid: 'ZN1' }) };
    };
    const api = new TwilioApi(creds, fetcher, uploader as never);
    const url = await api.uploadGreeting(new Uint8Array([1, 2, 3]), 0);
    expect(url).toBe('https://lancero-crm-1234-production.twil.io/voicemail-greeting.wav');
    expect(uploaded!.get('Path')).toBe('/voicemail-greeting.wav');
    expect(uploaded!.get('Visibility')).toBe('public');
    expect(seen).toContain('POST  UniqueName=lancero-crm&FriendlyName=LanceroCRM&IncludeCredentials=false');
    expect(seen).toContain('POST /ZS1/Builds AssetVersions=ZN1');
    expect(seen).toContain('POST /ZS1/Environments/ZE1/Deployments BuildSid=ZB1');
  });

  it('the incoming Bin waits a moment (answered from the start, so nothing is cut off), then plays your recording (or reads the greeting)', () => {
    const own = twimlBins('crm', 'Hi there', 'https://x.twil.io/voicemail-greeting.wav').incoming;
    expect(own).toContain('<Pause length="1"/>\n  <Play>https://x.twil.io/voicemail-greeting.wav</Play>');
    expect(own).not.toContain('<Say');
    expect(twimlBins('crm', 'Hi there').incoming).toContain('<Pause length="1"/>\n  <Say voice="Polly.Matthew">Hi there</Say>');
  });
});
