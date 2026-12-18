import { useCallback, useEffect, useState } from 'react';
import { api, fmtDateTime, fmtPhone } from '../api';
import { useApp } from '../App';
import { phone, usePhone } from '../phone';
import { toWav } from '../wav';
import { INCOMING_RING_SECONDS, RECORDING_CONSENT, type BlockedNumber, type PhoneCheck, type PhoneStatus } from '../../shared/phone';

// Settings → Calling, when the Dial button calls from this computer: your Twilio keys (kept in the secrets file, never
// shown again), the TwiML App, the three TwiML Bins to paste in Twilio (the 3-way switch picks which outgoing one the
// TwiML App uses), and a check that it all works. Until it's set up,
// a practice phone stands in on the Calling screen.

type BinUrlKey = 'outgoing_url' | 'outgoing_3way_url' | 'incoming_url';
const BINS = [['outgoing', 'outgoing_url'], ['outgoing_3way', 'outgoing_3way_url'], ['incoming', 'incoming_url']] as const;
const BIN_NAMES: Record<BinUrlKey, string> = { outgoing_url: 'Outgoing', outgoing_3way_url: 'Outgoing (3-way)', incoming_url: 'Incoming' };
const binUrls = (s: PhoneStatus): Record<BinUrlKey, string> => ({
  outgoing_url: s.settings.outgoing_url ?? '',
  outgoing_3way_url: s.settings.outgoing_3way_url ?? '',
  incoming_url: s.settings.incoming_url ?? '',
});

export function PhoneCard() {
  const { toast } = useApp();
  const [v, setV] = useState<PhoneStatus | null>(null);
  const [keys, setKeys] = useState({ account_sid: '', api_key_sid: '', api_key_secret: '' });
  const [app, setApp] = useState('');
  const [urls, setUrls] = useState<Record<BinUrlKey, string>>({ outgoing_url: '', outgoing_3way_url: '', incoming_url: '' });
  const [greeting, setGreeting] = useState('');
  const [busy, setBusy] = useState(false);
  const [checked, setChecked] = useState<PhoneCheck | null>(null);
  const load = useCallback(() => api.get<PhoneStatus>('/phone').then((s) => { setV(s); setApp(s.settings.twiml_app_sid ?? ''); setUrls(binUrls(s)); setGreeting(s.settings.voicemail_greeting); }).catch((e: Error) => toast(e.message, 'error')), [toast]);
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
    if (r) { setV(r); setKeys({ account_sid: '', api_key_sid: '', api_key_secret: '' }); phone.restart(); }
  };
  const forget = async () => {
    if (!window.confirm('Remove your Twilio keys from this computer? The Calling screen goes back to the practice phone.')) return;
    const r = await run(() => api.del<PhoneStatus>('/phone/keys'), 'Twilio keys removed');
    if (r) { setV(r); phone.restart(); }
  };
  const saveApp = async () => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { twiml_app_sid: app.trim() || null }), 'TwiML App saved');
    if (r) { setV(r); phone.restart(); }
  };
  const saveUrl = async (k: BinUrlKey) => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { [k]: urls[k].trim() || null }), `${BIN_NAMES[k]} Bin URL saved`);
    if (r) setV(r);
  };
  const saveGreeting = async () => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { voicemail_greeting: greeting }), 'Greeting saved. Copy the "Incoming" Bin below into Twilio again.');
    if (r) setV(r);
  };
  const saveThreeWay = async (on: boolean) => {
    const twilio = v.provider === 'twilio';
    const r = await run(
      () => api.put<PhoneStatus>('/phone/settings', { three_way: on }),
      `3-way calls ${on ? 'on' : 'off'}${twilio ? `. Your TwiML App now uses the "${on ? 'Outgoing (3-way)' : 'Outgoing'}" Bin.` : ''}`,
    );
    if (r) setV(r);
  };
  const saveRecord = async (on: boolean) => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { record_calls: on }), on ? 'Calls will be recorded from the next call on' : 'Calls are no longer recorded');
    if (r) setV(r);
  };
  const check = async () => {
    setChecked(null);
    const r = await run(() => api.post<PhoneCheck>('/phone/check', {}));
    if (r) {
      toast(`Twilio works: ${r.account}${r.app ? `, TwiML App "${r.app}"` : ''}`);
      setChecked(r);
    }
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
                In the Twilio Console: the Account SID is on the home page. Make the API key under Account → API keys & tokens (Standard, United States region). The
                secret is the key's own secret, shown once when you make it, not the Auth Token on the home page. They're kept in this computer's secrets file, never in the database, exports or backups.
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
          <span className="help">Voice → TwiML Apps → create one. Once the outgoing Bins' URLs are saved below, the CRM sets its Request URL for you.</span>
        </span>

        <label>Voicemail greeting</label>
        <span>
          <span className="row" style={{ gap: 6 }}>
            <textarea aria-label="Voicemail greeting" rows={2} maxLength={400} value={greeting} onChange={(e) => setGreeting(e.target.value)} />
            <button className="btn small" disabled={busy || greeting.trim() === v.settings.voicemail_greeting} onClick={saveGreeting}>Save</button>
          </span>
          <GreetingRecording status={v} onSaved={setV} busy={busy} run={run} />
          <span className="help">
            What callers hear when you don't answer in {INCOMING_RING_SECONDS} seconds, the CRM is closed, or you decline: your own recording if
            you saved one, or else Twilio reads the text out. Then it records their message (up to 2 minutes). It's part of the "Incoming" Bin, so
            paste that Bin again after changing the text, or after saving your first recording (a new recording later needs no new paste).
            Voicemails show in the call bar, on the lead's calls and on Call history. Twilio charges about 0.25¢ a minute to record.
          </span>
        </span>

        <label>3-way calls</label>
        <span>
          <label className="choice-inline">
            <input type="checkbox" checked={v.settings.three_way} disabled={busy} onChange={(e) => void saveThreeWay(e.target.checked)} /> Add a caller and Hold on calls
          </label>
          <span className="help">
            Each call becomes a private Twilio conference room: you join it, and the CRM calls the lead in, then anyone you add.
            Twilio charges about $0.0018 a minute for each person in the room on top of the call (about 22¢ an hour for a 2-person call).
            Turning it on or off points your TwiML App at the matching outgoing Bin below, so there's nothing to change in Twilio. Turned off, calls work as before.
          </span>
        </span>

        <label>Record calls</label>
        <span>
          <label className="choice-inline">
            <input type="checkbox" checked={v.settings.record_calls} disabled={busy} onChange={(e) => void saveRecord(e.target.checked)} /> {RECORDING_CONSENT}
          </label>
          <span className="help">
            Ticked, each call is recorded on this computer from when the lead answers, both sides, and the AI here writes it out as "You" and "Lead".
            Play it and read it on the lead's calls. Nothing is recorded on Twilio and the sound never leaves this computer; recordings are kept in
            the CRM's data folder (recordings). Untick it to stop recording.
          </span>
        </span>

        <label>Blocked numbers</label>
        <BlockedNumbers />

        <label>TwiML Bins</label>
        <span>
          <span className="help">
            In Twilio, make three TwiML Bins (Develop → TwiML Bins) with this text, and paste each Bin's URL here. "Outgoing" calls the lead from your caller ID,
            "Outgoing (3-way)" puts you in a room the CRM calls the lead into, and the 3-way switch picks which one your TwiML App uses
            (now: {v.settings.three_way ? '"Outgoing (3-way)"' : '"Outgoing"'}). "Incoming" rings this CRM when someone calls one of your numbers back,
            and takes a voicemail when you don't answer; numbers you buy with New number get it, and put it on your other numbers yourself
            (Phone Numbers → your number → A call comes in).
          </span>
          {BINS.map(([w, k]) => (
            <span key={w} className="twiml">
              <b>{BIN_NAMES[k]}</b> <button className="btn small" onClick={() => void copy(v.twiml[w], w)}>Copy</button>
              <pre>{v.twiml[w]}</pre>
              <span className="row" style={{ gap: 6 }}>
                <input aria-label={`${BIN_NAMES[k]} TwiML Bin URL`} placeholder="https://handler.twilio.com/twiml/EH…" value={urls[k]} onChange={(e) => setUrls({ ...urls, [k]: e.target.value })} />
                <button className="btn small" disabled={busy || urls[k].trim() === (v.settings[k] ?? '')} onClick={() => void saveUrl(k)}>Save</button>
              </span>
            </span>
          ))}
        </span>
      </div>
      {checked && (
        <div className="help">
          {checked.app_url && (
            <p>
              Your TwiML App sends calls to <code>{checked.app_url}</code>
              {checked.app_bin ? `, the "${BIN_NAMES[`${checked.app_bin}_url`]}" Bin.` : '.'}
            </p>
          )}
          {checked.errors.length === 0 ? <p>Twilio has no recent errors.</p> : (
            <>
              <p>Twilio's latest errors (Monitor → Errors in Twilio), newest first:</p>
              <ul>
                {checked.errors.map((e, i) => (
                  <li key={i}>
                    {fmtDateTime(e.at)}: <b>{e.code}</b> {e.message}{' '}
                    {e.more_info && <a href={e.more_info} target="_blank" rel="noreferrer">what it means</a>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Your own voicemail greeting: record it with your headset (or pick an audio file), listen back, and save. The CRM turns
 * it into a WAV and puts it on your Twilio account, where the incoming Bin plays it (`Phone.saveGreeting`).
 */
/** Numbers you blocked (Block on a call ringing in, a missed call or a call in), with Unblock. */
function BlockedNumbers() {
  const { toast } = useApp();
  const [list, setList] = useState<BlockedNumber[] | null>(null);
  useEffect(() => {
    api.get<BlockedNumber[]>('/phone/blocked').then(setList, (e: Error) => toast(`Couldn't load blocked numbers: ${e.message}`, 'error'));
  }, [toast]);
  const unblock = async (e164: string) => {
    try {
      await phone.unblock(e164);
      setList((l) => l?.filter((b) => b.e164 !== e164) ?? null);
    } catch (e) {
      toast(`Couldn't unblock it: ${(e as Error).message}`, 'error');
    }
  };
  if (!list) return <span />;
  return (
    <span>
      {list.length === 0 ? <span className="help">None. Block a caller from the call bar while they ring, or from a missed call.</span> : (
        <ul className="plain">
          {list.map((b) => (
            <li key={b.e164}>
              {fmtPhone(b.e164)} <span className="muted">blocked {fmtDateTime(b.at)}{b.note ? ` · ${b.note}` : ''}</span>{' '}
              <button className="btn small" onClick={() => void unblock(b.e164)}>Unblock</button>
            </li>
          ))}
        </ul>
      )}
      <span className="help">Their calls are hung up on before they ring here, so they don't get your voicemail, and send no alerts.</span>
    </span>
  );
}

function GreetingRecording({ status, onSaved, busy, run }: {
  status: PhoneStatus;
  onSaved: (s: PhoneStatus) => void;
  busy: boolean;
  run: <T>(f: () => Promise<T>, ok: string) => Promise<T | null>;
}) {
  const { toast } = useApp();
  const mic = usePhone().input;
  const [take, setTake] = useState<{ blob: Blob; url: string } | null>(null);
  const [recording, setRecording] = useState<MediaRecorder | null>(null);
  useEffect(() => () => { if (take) URL.revokeObjectURL(take.url); }, [take]);
  const keep = (blob: Blob) => setTake({ blob, url: URL.createObjectURL(blob) });
  const record = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: mic ? { deviceId: { exact: mic } } : true });
      const rec = new MediaRecorder(stream);
      const parts: Blob[] = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      rec.onstop = () => {
        for (const t of stream.getTracks()) t.stop();
        setRecording(null);
        keep(new Blob(parts, { type: rec.mimeType }));
      };
      rec.start();
      setRecording(rec);
    } catch (e) {
      toast(`Couldn't use the microphone: ${(e as Error).message}`, 'error');
    }
  };
  const save = async () => {
    if (!take) return;
    const first = !status.settings.greeting_url;
    const r = await run(async () => {
      const wav = await toWav(take.blob);
      return api.upload<PhoneStatus>('/phone/greeting', new File([wav as BlobPart], 'voicemail-greeting.wav'));
    }, first ? 'Greeting saved on Twilio. Copy the "Incoming" Bin below into Twilio again.' : 'New greeting saved. Callers hear it from now on.');
    if (r) { onSaved(r); setTake(null); }
  };
  const readOut = async () => {
    const r = await run(() => api.put<PhoneStatus>('/phone/settings', { greeting_url: null }), 'Back to the read-out greeting. Copy the "Incoming" Bin below into Twilio again.');
    if (r) onSaved(r);
  };
  return (
    <span className="greeting-recording">
      <span className="row" style={{ gap: 6, alignItems: 'center' }}>
        <b>Your own recording:</b>
        {status.settings.greeting_url && !take && (
          <>
            <audio controls preload="none" src={status.settings.greeting_url} aria-label="Your saved greeting" />
            <button type="button" className="btn small" disabled={busy} onClick={() => void readOut()}>Use the read-out greeting instead</button>
          </>
        )}
        {!status.settings.greeting_url && !take && !recording && <span className="muted">none yet (Twilio reads the text below)</span>}
      </span>
      <span className="row" style={{ gap: 6, alignItems: 'center', marginTop: 4 }}>
        {recording ? (
          <button type="button" className="btn small danger" onClick={() => recording.stop()}>■ Stop recording</button>
        ) : (
          <button type="button" className="btn small" disabled={busy} onClick={() => void record()}>● Record a greeting</button>
        )}
        <label className="btn small">
          Use an audio file
          <input type="file" accept="audio/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) keep(f); e.target.value = ''; }} />
        </label>
        {take && (
          <>
            <audio controls src={take.url} aria-label="Your new greeting" />
            <button type="button" className="btn small primary" disabled={busy} onClick={() => void save()}>Save this greeting</button>
            <button type="button" className="btn small" onClick={() => setTake(null)}>Discard</button>
          </>
        )}
      </span>
    </span>
  );
}
