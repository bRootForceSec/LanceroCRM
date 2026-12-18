import { useEffect, useRef, useState } from 'react';
import { api, fmtPhone, type CallerNumber } from '../api';
import { useApp } from '../App';
import { Modal } from './CallListDialogs';
import { writeOut } from '../transcribe';
import { codeFrom } from '../callText';
import type { CallIn } from '../../shared/phone';

// ARMOR's free spam check on the Numbers page: the badge in the Reputation column and the dialog that runs a check.
// The server talks to ARMOR (domain/spamCheck.ts); a finished check fills in the checklist and the reputation.

export interface SpamCheck {
  set_id: string;
  started_at: string;
  verdict: 'running' | 'flagged' | 'clear' | 'inconclusive';
  carriers: { carrier: string; outcome: 'flagged' | 'clear' | 'not_connected' | 'pending'; label?: string | null }[];
  results_url: string | null;
  finished_at: string | null;
}
interface Results { check: SpamCheck | null; retry_after_seconds: number | null; status_message: string | null }

const OUTCOME = { flagged: 'Flagged as spam', clear: 'Clear', not_connected: 'Did not connect', pending: 'Testing…' };
const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' });

export function SpamBadge({ check }: { check: SpamCheck | undefined }) {
  if (!check) return <span className="badge">Not checked</span>;
  const named = (o: string) => check.carriers.filter((c) => c.outcome === o).map((c) => c.carrier).join(', ');
  const [cls, text] =
    check.verdict === 'running' ? ['', 'Testing…']
    : check.verdict === 'flagged' ? ['spam-flagged', `Flagged: ${named('flagged')}`]
    : check.verdict === 'clear' ? ['spam-clean', 'Clean']
    : ['spam-gaps', `No flags, didn't connect: ${named('not_connected') || 'some carriers'}`];
  return (
    <span className="nowrap">
      <span className={`badge ${cls}`}>{text}</span>
      <span className="muted small"> checked {shortDate(check.finished_at ?? check.started_at)}</span>
      {check.results_url && <> <a href={check.results_url} target="_blank" rel="noreferrer">Report</a></>}
    </span>
  );
}

export function SpamCheckDialog({ n, onClose, onChanged }: { n: CallerNumber; onClose: () => void; onChanged: () => void }) {
  const { toast } = useApp();
  const [step, setStep] = useState<'call' | 'code' | 'testing' | 'done'>('call');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [codeFound, setCodeFound] = useState(false);
  const [startedAt, setStartedAt] = useState<string | null>(null);
  const [res, setRes] = useState<Results | null>(null);
  const typed = useRef(false);

  const fail = (e: unknown) => toast(`Spam check: ${(e as Error).message}`, 'error');

  const callMe = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ started_at: string }>(`/numbers/${n.id}/spam-check/start`, {});
      setStartedAt(r.started_at);
      setStep('code');
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  // While you wait for the code: look for ARMOR's call in this number's voicemail and fill the code in from its text.
  useEffect(() => {
    if (step !== 'code' || !startedAt) return;
    let stop = false;
    const look = async () => {
      try {
        await api.post('/phone/calls-in/check', {});
        const calls = await api.get<CallIn[]>('/phone/calls-in', { from: startedAt, to: new Date(Date.now() + 60_000).toISOString() });
        for (const c of calls.filter((x) => x.to_e164 === n.e164).sort((a, b) => b.started_at.localeCompare(a.started_at))) {
          if (!c.transcript) {
            if (c.voicemail_seconds) writeOut(c.id);
            continue;
          }
          const found = codeFrom(c.transcript);
          if (found && !stop && !typed.current) {
            setCode(found);
            setCodeFound(true);
          }
          break;
        }
      } catch (e) {
        // Only the auto-fill stops working; you can still type the code.
        if (!stop) toast(`Couldn't read the voicemail for the code: ${(e as Error).message}`, 'error');
        stop = true;
      }
    };
    void look();
    const t = setInterval(() => !stop && void look(), 10_000);
    return () => { stop = true; clearInterval(t); };
  }, [step, startedAt, n.e164, toast]);

  const startTest = async () => {
    setBusy(true);
    try {
      await api.post(`/numbers/${n.id}/spam-check/confirm`, { code: code.trim() });
      setStep('testing');
      onChanged();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  // Testing: ask for the results as often as ARMOR says to.
  useEffect(() => {
    if (step !== 'testing') return;
    let t: ReturnType<typeof setTimeout> | undefined;
    let stop = false;
    const poll = async () => {
      try {
        const r = await api.get<Results>(`/numbers/${n.id}/spam-check`);
        if (stop) return;
        setRes(r);
        if (r.check && r.check.verdict !== 'running') {
          setStep('done');
          onChanged();
          return;
        }
        t = setTimeout(poll, (r.retry_after_seconds ?? 10) * 1000);
      } catch (e) {
        fail(e);
        if (!stop) t = setTimeout(poll, 15_000);
      }
    };
    void poll();
    return () => { stop = true; clearTimeout(t); };
    // fail and onChanged are fresh each render; the poll only restarts on a new step.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, n.id]);

  const check = res?.check;
  return (
    <Modal title={`Check ${n.label ? `${n.label} · ` : ''}${fmtPhone(n.e164)} for spam`} onClose={onClose} closeButton>
      {step === 'call' && (
        <>
          <p>ARMOR will call this number and read a 5-digit code. Answer it in the call bar, or let it go to voicemail.</p>
          <p className="muted small">Then ARMOR places test calls from this number to AT&amp;T, T-Mobile and Verizon phones and shows how each one labels it. Free, no account.</p>
          <button className="btn primary" onClick={callMe} disabled={busy}>{busy ? 'Calling…' : 'Call me with the code'}</button>
        </>
      )}
      {step === 'code' && (
        <form onSubmit={(e) => { e.preventDefault(); void startTest(); }}>
          <p>ARMOR is calling {fmtPhone(n.e164)}. Type the code it reads out{codeFound ? '' : ', or wait: if it goes to voicemail, the code is filled in from it'}.</p>
          <div className="row" style={{ alignItems: 'flex-end' }}>
            <label className="field"><span>Code</span>
              <input value={code} autoFocus inputMode="numeric" maxLength={8} placeholder="12345"
                onChange={(e) => { typed.current = true; setCode(e.target.value.replace(/\D/g, '')); }} />
            </label>
            <button className="btn primary" type="submit" disabled={busy || !/^\d{4,8}$/.test(code)}>{busy ? 'Starting…' : 'Start the test'}</button>
          </div>
          {codeFound && <p className="muted small">Filled in from the voicemail. Check it before you start.</p>}
          <button type="button" className="btn small" onClick={callMe} disabled={busy}>Call again</button>
        </form>
      )}
      {(step === 'testing' || step === 'done') && (
        <>
          {step === 'testing' && <p>Testing on AT&amp;T, T-Mobile and Verizon, about 1-2 minutes. {res?.status_message && <span className="muted">{res.status_message}</span>}</p>}
          {step === 'done' && check && (
            <p><SpamBadge check={check} /></p>
          )}
          {step === 'done' && check?.verdict === 'inconclusive' && <p className="muted small">A carrier didn't connect, so the number is left as "Investigating". Testing again later usually fills the gap.</p>}
          <table className="grid">
            <thead><tr><th>Carrier</th><th>Result</th></tr></thead>
            <tbody>
              {(check?.carriers.length ? check.carriers : ['AT&T', 'T-Mobile', 'Verizon'].map((c) => ({ carrier: c, outcome: 'pending' as const, label: null }))).map((c) => (
                <tr key={c.carrier}>
                  <td>{c.carrier}</td>
                  <td className={c.outcome === 'flagged' ? 'spam-flagged-text' : c.outcome === 'clear' ? 'spam-clean-text' : ''}>
                    {OUTCOME[c.outcome]}{c.label && c.outcome === 'flagged' ? ` ("${c.label}")` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {check?.results_url && <p><a href={check.results_url} target="_blank" rel="noreferrer">Full report with screenshots</a></p>}
          {step === 'done' && <p className="muted small">Saved to this number's checklist and reputation.</p>}
        </>
      )}
    </Modal>
  );
}
