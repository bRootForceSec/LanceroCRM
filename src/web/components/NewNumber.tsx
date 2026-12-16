import { useEffect, useState } from 'react';
import { api, fmtDateTime, fmtPhone, type CallerNumber } from '../api';
import { useApp } from '../App';
import { setStored } from '../storage';
import { LAST_NUMBER_KEY } from '../pages/LogCall';
import { Modal } from './CallListDialogs';
import { RELEASE_AFTER_DAYS, type AvailableNumber } from '../../shared/phone';

interface Town { name: string; state: string; county: string; lat: number; lng: number }
/** "In town": Twilio's distance for numbers billed from the town itself. */
const IN_TOWN = 5;

// New number: when your caller ID is burned, type an area code, pick one of the numbers Twilio has free, and the CRM
// buys it, makes it your caller ID, and retires the old one as burned. A Twilio number you replace keeps ringing the
// CRM for RELEASE_AFTER_DAYS days (callbacks), then is given back so you stop paying for it.

const areaOf = (e164: string | null | undefined) => (e164 && /^\+1\d{10}$/.test(e164) ? e164.slice(2, 5) : '');

export function NewNumberDialog({ replaces, onDone, onClose }: {
  /** The caller ID being replaced (retired as burned), if any. */
  replaces: CallerNumber | null;
  onDone: (numberId: string) => void;
  onClose: () => void;
}) {
  const { toast, reloadMeta } = useApp();
  const [area, setArea] = useState(areaOf(replaces?.e164));
  const [found, setFound] = useState<{ numbers: AvailableNumber[]; monthly_price: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [label, setLabel] = useState(replaces?.label ?? '');
  // Near a town: what you typed, the towns it matches, the one you picked and how far out to look.
  const [typed, setTyped] = useState('');
  const [matches, setMatches] = useState<Town[]>([]);
  const [town, setTown] = useState<Town | null>(null);
  const [miles, setMiles] = useState(10);
  const [custom, setCustom] = useState('');
  const [where, setWhere] = useState('');
  useEffect(() => {
    if (town || typed.trim().length < 2) return setMatches([]);
    const t = setTimeout(() => {
      api.get<Town[]>('/phone/towns', { q: typed }).then(setMatches, (e: Error) => toast(`Couldn't look up towns: ${e.message}`, 'error'));
    }, 150);
    return () => clearTimeout(t);
  }, [typed, town, toast]);

  const look = async (params: Record<string, string>, desc: string) => {
    setBusy(true);
    try {
      setFound(await api.get<{ numbers: AvailableNumber[]; monthly_price: number | null }>('/phone/numbers/available', params));
      setWhere(desc);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const search = async (code = area) => {
    if (/^\d{3}$/.test(code)) await look({ area_code: code }, code);
  };
  /** The miles you typed: any distance up to Twilio's 500. */
  const applyCustom = () => {
    const m = Math.min(500, Math.round(Number(custom)));
    if (!(m >= 1)) return;
    setCustom(String(m));
    setMiles(m);
    if (town) near(town, m);
  };
  const near = (t: Town, m = miles) => {
    setTown(t);
    setTyped(`${t.name}, ${t.state}`);
    setMatches([]);
    void look({ lat: String(t.lat), lng: String(t.lng), miles: String(m) }, `${m === IN_TOWN ? 'in' : `within ${m} miles of`} ${t.name}, ${t.state}`);
  };
  // The area code you were calling from comes filled in: look straight away.
  useEffect(() => { if (/^\d{3}$/.test(areaOf(replaces?.e164))) void search(areaOf(replaces?.e164)); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const buy = async (n: AvailableNumber) => {
    setBusy(true);
    try {
      const r = await api.post<{ id: string; e164: string; replaced: { e164: string; release_after: string | null } | null }>('/phone/numbers', {
        e164: n.e164, label: label.trim() || null, replaces_number_id: replaces?.id ?? null,
      });
      setStored(LAST_NUMBER_KEY, r.id);
      await reloadMeta();
      toast(`You're calling from ${fmtPhone(r.e164)} now.${r.replaced ? ` ${fmtPhone(r.replaced.e164)} is retired as burned${r.replaced.release_after ? `; callbacks to it ring here until ${fmtDateTime(r.replaced.release_after)}` : ''}.` : ''}`);
      onDone(r.id);
    } catch (e) {
      toast((e as Error).message, 'error');
      setBusy(false);
    }
  };

  return (
    <Modal title="New number" onClose={onClose} closeButton onSubmit={() => void search()}>
      <p className="help">
        {replaces ? <>Replaces {fmtPhone(replaces.e164)}, which is retired as burned.{replaces.provider === 'twilio' ? ` Callbacks to it keep ringing here for ${RELEASE_AFTER_DAYS} days, then it goes back to Twilio.` : ''} </> : null}
        Clicking a number buys it on your Twilio account.
      </p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        <label className="field">
          <span>Area code</span>
          <input aria-label="Area code" value={area} inputMode="numeric" maxLength={3} autoFocus onChange={(e) => setArea(e.target.value.replace(/\D/g, ''))} />
        </label>
        <label className="field">
          <span>Label (optional)</span>
          <input aria-label="Label for the new number" value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <button className="btn" type="submit" disabled={busy || area.length !== 3}>Look</button>
      </div>
      <div className="row near-town" style={{ alignItems: 'flex-end' }}>
        <label className="field town-field">
          <span>Or near a town (or ZIP)</span>
          <input aria-label="Town or ZIP" value={typed} placeholder="e.g. La Porte, IN" autoComplete="off" role="combobox" aria-expanded={matches.length > 0}
            onChange={(e) => { setTyped(e.target.value); setTown(null); }}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (matches[0]) near(matches[0]); } }} />
          {matches.length > 0 && (
            <ul className="town-matches" role="listbox" aria-label="Towns">
              {matches.map((t) => (
                <li key={`${t.name}|${t.state}`} role="option" aria-selected={false}>
                  <button type="button" onClick={() => near(t)}>{t.name}, {t.state} <span className="muted">{t.county} Co.</span></button>
                </li>
              ))}
            </ul>
          )}
        </label>
        <span className="row" role="group" aria-label="How far" style={{ gap: 4 }}>
          {[IN_TOWN, 10, 25, 50, 100].map((m) => (
            <button key={m} type="button" className={`btn small ${miles === m ? 'primary' : ''}`} aria-pressed={miles === m} disabled={busy}
              onClick={() => { setMiles(m); setCustom(''); if (town) near(town, m); }}>
              {m === IN_TOWN ? 'In town' : `${m} mi`}
            </button>
          ))}
          {/* Any distance: Twilio's own limit is 500 miles. */}
          <label className="choice-inline">or
            <input type="number" aria-label="Miles" min={1} max={500} style={{ width: 70, margin: '0 4px' }} placeholder="mi"
              value={custom} onChange={(e) => setCustom(e.target.value)}
              onBlur={() => applyCustom()} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); applyCustom(); } }} />
            mi
          </label>
        </span>
      </div>
      {found && (found.numbers.length === 0 ? (
        <p className="warn">Twilio has no numbers free {/^\d{3}$/.test(where) ? `in ${where}` : where} right now. {/^\d{3}$/.test(where) ? 'Try a nearby area code.' : 'Try a wider distance.'}</p>
      ) : (
        <>
          <p className="help">{found.monthly_price != null ? `$${found.monthly_price.toFixed(2)} a month each.` : "Twilio didn't say the price (usually about $1.15 a month)."} Pick one:</p>
          <div className="choices">
            {found.numbers.map((n) => (
              <button key={n.e164} type="button" className="btn" disabled={busy} onClick={() => void buy(n)}>
                <b>{fmtPhone(n.e164)}</b>{n.town ? ` · ${n.town}${n.region ? `, ${n.region}` : ''}` : ''}
                {n.town_from === 'rate_center' && <span className="muted" title="Twilio didn't name the town, so this is the rate center the number belongs to"> ≈</span>}
                {n.miles != null && <span className="muted"> · {n.miles < 1 ? 'in town' : `${n.miles} mi`}</span>}
              </button>
            ))}
          </div>
        </>
      ))}
    </Modal>
  );
}
