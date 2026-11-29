import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useApp } from '../App';
import type { PhoneStatus } from '../../shared/phone';

// Settings → Calling, when the Dial button calls from this computer: your Twilio keys (kept in the secrets file, never
// shown again), the TwiML App, the two TwiML Bins to paste in Twilio, and a check that it all works. Until it's set up,
// a practice phone stands in on the Calling screen.

export function PhoneCard() {
  const { toast } = useApp();
  const [v, setV] = useState<PhoneStatus | null>(null);
  const [keys, setKeys] = useState({ account_sid: '', api_key_sid: '', api_key_secret: '' });
  const [app, setApp] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => api.get<PhoneStatus>('/phone').then((s) => { setV(s); setApp(s.settings.twiml_app_sid ?? ''); }).catch((e: Error) => toast(e.message, 'error')), [toast]);
  useEffect(() => void load(), [load]);
  if (!v) return null;

  const run = async <T,>(what: () => Promise<T>, done?: string): Promise<T | null> => {
    setBusy(true);
    try {
      const r = await what();
      if (done) toast(done);
      return r;
    } catch (e) {
      toast((e as Error).message, 'error');
      return null;
    } finally {
      setBusy(false);
    }
  };
  const saveKeys = async () => {
    const r = await run(() => api.put<PhoneStatus>('/phone/keys', keys), 'Twilio keys saved');
    if (r) { setV(r); setKeys({ account_sid: '', api_key_sid: '', api_key_secret: '' }); }
  };
  const forget = async () => {
    if (!window.confirm('Remove your Twilio keys from this computer? The Calling screen goes back to the practice phone.')) return;
    const r = await run(() => api.del<PhoneStatus>('/phone/keys'), 'Twilio keys removed');
    if (r) setV(r);
  };
  const saveApp = async () => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { twiml_app_sid: app.trim() || null }), 'TwiML App saved');
    if (r) setV(r);
  };
  const check = async () => {
    const r = await run(() => api.post<{ account: string; app: string | null }>('/phone/check', {}));
    if (r) toast(`Twilio works: ${r.account}${r.app ? `, TwiML App "${r.app}"` : ''}`);
  };
  const copy = (text: string, what: string) =>
    navigator.clipboard.writeText(text).then(() => toast(`Copied the ${what} TwiML`), () => toast('Could not copy; select the text instead', 'error'));
  const saved = v.saved.twilio_account_sid && v.saved.twilio_api_key_sid && v.saved.twilio_api_key_secret;

  return (
    <div className="card">
      <h2>Calling from this computer (Twilio)</h2>
      <p className="help">
        {v.provider === 'twilio'
          ? 'Set up: calls go out through Twilio with your headset.'
          : `Until this is set up, the Calling screen has a practice phone that pretends to call. Still needed: ${v.missing.join(' and ')}.`}
      </p>
      <div className="settings-grid">
        <label>Twilio keys</label>
        <span>
          {saved ? (
            <span className="row" style={{ gap: 6 }}>
              Saved on this computer. <button className="btn small" disabled={busy} onClick={check}>Check they work</button>
              <button className="btn small danger" disabled={busy} onClick={forget}>Remove</button>
            </span>
          ) : (
            <>
              <span className="row" style={{ gap: 6 }}>
                <input aria-label="Account SID" placeholder="Account SID (AC…)" value={keys.account_sid} onChange={(e) => setKeys({ ...keys, account_sid: e.target.value })} />
                <input aria-label="API key SID" placeholder="API key SID (SK…)" value={keys.api_key_sid} onChange={(e) => setKeys({ ...keys, api_key_sid: e.target.value })} />
                <input aria-label="API key secret" type="password" placeholder="API key secret" value={keys.api_key_secret} onChange={(e) => setKeys({ ...keys, api_key_secret: e.target.value })} />
                <button className="btn small primary" disabled={busy || !keys.account_sid || !keys.api_key_sid || !keys.api_key_secret} onClick={saveKeys}>Save</button>
              </span>
              <span className="help">
                In the Twilio Console: the Account SID is on the home page. Make the API key under Account → API keys & tokens (Standard). The secret is
                shown once. They're kept in this computer's secrets file, never in the database, exports or backups.
              </span>
            </>
          )}
        </span>

        <label>TwiML App SID</label>
        <span>
          <span className="row" style={{ gap: 6 }}>
            <input aria-label="TwiML App SID" placeholder="AP…" value={app} onChange={(e) => setApp(e.target.value)} />
            <button className="btn small" disabled={busy || app.trim() === (v.settings.twiml_app_sid ?? '')} onClick={saveApp}>Save</button>
          </span>
          <span className="help">Voice → TwiML Apps → create one, with its Voice Request URL set to the "outgoing" TwiML Bin's URL below.</span>
        </span>

        <label>TwiML Bins</label>
        <span>
          <span className="help">
            In Twilio, make two TwiML Bins (Develop → TwiML Bins) with this text. "Outgoing" calls the lead from your caller ID; use its URL on the TwiML App.
            "Incoming" rings this CRM when someone calls one of your numbers back; put its URL on each number (Phone Numbers → your number → A call comes in).
          </span>
          {(['outgoing', 'incoming'] as const).map((w) => (
            <span key={w} className="twiml">
              <b>{w === 'outgoing' ? 'Outgoing' : 'Incoming'}</b> <button className="btn small" onClick={() => void copy(v.twiml[w], w)}>Copy</button>
              <pre>{v.twiml[w]}</pre>
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}
