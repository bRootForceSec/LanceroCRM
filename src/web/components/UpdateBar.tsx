import { useCallback, useEffect, useState } from 'react';
import { api, fmtDateTime } from '../api';
import { useApp } from '../App';
import { getStored, setStored } from '../storage';

export interface UpdateStatus {
  managed: boolean;
  runtime?: 'desktop' | 'service' | 'folder' | 'manual';
  current: { commit: string; version?: string; built_at: string | null };
  staged: { commit: string; from: string | null; changes: string[]; at: string } | null;
  last_check: { ok: boolean; error?: string; latest?: string; at: string } | null;
  last_apply: { ok: boolean; from: string | null; to: string; error?: string; rolled_back?: boolean; changes?: string[]; at: string } | null;
}

// Desktop and folder releases are numbered (0.2.57); the Linux service uses git commits.
const short = (c: string | null | undefined) => (c ? (/^\d+\.\d+/.test(c) ? c : c.slice(0, 7)) : '—');
const LATER_KEY = 'mpcrm.update.later';
const SEEN_KEY = 'mpcrm.update.seen';


export function useUpdateStatus(pollMs = 5 * 60_000) {
  const [s, setS] = useState<UpdateStatus | null>(null);
  const load = useCallback(() => api.get<UpdateStatus>('/update').then(setS).catch(() => {}), []); // polled; fails while the app restarts for an update
  useEffect(() => {
    void load();
    const t = window.setInterval(load, pollMs);
    window.addEventListener('focus', load);
    return () => {
      window.clearInterval(t);
      window.removeEventListener('focus', load);
    };
  }, [load, pollMs]);
  return { status: s, reload: load };
}

/** Waits for the restarted server to report the new version, then reloads the page. */
async function waitForVersion(commit: string, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1500));
    try {
      const r = await fetch('/healthz', { cache: 'no-store' });
      const h = r.ok ? await r.json() : null;
      if (h && (h.commit === commit || h.version === commit)) return true;
    } catch {
      // restarting
    }
  }
  return false;
}

/** Bar under the top menu: "Update ready", "Updating…", or a failed-update notice. Never restarts on its own. */
export function UpdateBar() {
  const { toast } = useApp();
  const { status, reload } = useUpdateStatus();
  const [later, setLater] = useState(() => getStored(LATER_KEY));
  const [seen, setSeen] = useState(() => getStored(SEEN_KEY));
  const [showChanges, setShowChanges] = useState(false);
  const [updating, setUpdating] = useState(false);

  if (!status?.managed) return null;
  const a = status.last_apply;

  if (updating) {
    return <div className="update-bar">Installing the update. The app restarts and this page reloads by itself…</div>;
  }

  if (a && !a.ok && seen !== a.at) {
    return (
      <div className="update-bar bad" role="alert">
        <span>Update to version {short(a.to)} did not work. {a.error}</span>
        <button className="btn small" onClick={() => { setStored(SEEN_KEY, a.at); setSeen(a.at); }}>OK</button>
      </div>
    );
  }

  const st = status.staged;
  if (!st || later === `${st.commit}:${new Date().toDateString()}`) return null;

  const restart = async () => {
    setUpdating(true);
    try {
      await api.post('/update/apply', {});
    } catch (e: any) {
      setUpdating(false);
      toast(e.message, 'error');
      return;
    }
    if (await waitForVersion(st.commit)) {
      location.reload();
    } else {
      // Rolled back or still starting: show whatever the updater recorded.
      setUpdating(false);
      await reload();
    }
  };

  return (
    <div className="update-bar" role="status">
      <span>
        <b>Update ready.</b> {st.changes.length ? `${st.changes.length} change${st.changes.length === 1 ? '' : 's'}.` : ''}{' '}
        It installs itself at 3 AM if you leave it.
      </span>
      {st.changes.length > 0 && (
        <button className="btn small" onClick={() => setShowChanges((v) => !v)}>{showChanges ? 'Hide' : "What's new"}</button>
      )}
      <button className="btn small primary" onClick={restart}>Restart now</button>
      <button
        className="btn small"
        onClick={() => {
          const v = `${st.commit}:${new Date().toDateString()}`;
          setStored(LATER_KEY, v);
          setLater(v);
        }}
      >
        Later
      </button>
      {showChanges && (
        <ul className="update-changes">
          {st.changes.map((c, i) => <li key={i}>{c}</li>)}
        </ul>
      )}
    </div>
  );
}

/** Version and update details for the Settings page. */
export function UpdatePanel() {
  const { toast } = useApp();
  const { status, reload } = useUpdateStatus(30_000);
  if (!status) return null;
  const check = async () => {
    try {
      await api.post('/update/check', {});
      toast('Checking for updates. The bar appears at the top when one is ready.');
      window.setTimeout(reload, 5000);
    } catch (e: any) {
      toast(e.message, 'error');
    }
  };
  return (
    <div className="card">
      <h2>Version and updates</h2>
      <p>
        Version <b>{(status.runtime === 'desktop' || status.runtime === 'folder') && status.current.version ? status.current.version : short(status.current.commit)}</b>
        {status.current.built_at && <> · built {fmtDateTime(status.current.built_at)}</>}
      </p>
      {!status.managed ? (
        status.runtime === 'desktop' ? (
          <p className="help">This copy of the desktop app doesn't update itself. Download new versions from the Releases page on GitHub.</p>
        ) : (
          <p className="help">This copy was started by hand, so it doesn't update itself. Run <code>bash scripts/install.sh</code> once to install the self-updating version.</p>
        )
      ) : (
        <>
          <p className="help">
            {status.last_check
              ? status.last_check.ok
                ? `Last checked ${fmtDateTime(status.last_check.at)}.`
                : `Last check ${fmtDateTime(status.last_check.at)} failed: ${status.last_check.error}`
              : 'Not checked yet.'}{' '}
            {status.staged ? `Version ${short(status.staged.commit)} is ready to install.` : ''}
          </p>
          {status.last_apply && (
            <p className="help">
              Last update {fmtDateTime(status.last_apply.at)}: {status.last_apply.ok ? `installed version ${short(status.last_apply.to)}.` : status.last_apply.error}
            </p>
          )}
          <button className="btn" onClick={check}>Check now</button>
        </>
      )}
      {status.runtime === 'folder' && <StopCrm />}
    </div>
  );
}

/** The folder: stops the CRM as closing its window does, for when that window can't be found. */
function StopCrm() {
  const { toast } = useApp();
  const [step, setStep] = useState<'idle' | 'sure' | 'stopped'>('idle');
  const stop = async () => {
    try {
      await api.post('/app/quit', {});
      setStep('stopped');
    } catch (e) {
      toast((e as Error).message, 'error');
      setStep('idle');
    }
  };
  if (step === 'stopped') return <p className="warn">LanceroCRM has stopped. Start it again with the Start file in its folder.</p>;
  return (
    <p className="row">
      {step === 'idle' ? (
        <button className="btn" onClick={() => setStep('sure')}>Stop the CRM</button>
      ) : (
        <>
          <span>Stop it? This page stops working until you start it again.</span>
          <button className="btn danger" onClick={() => void stop()}>Yes, stop it</button>
          <button className="btn" onClick={() => setStep('idle')}>Cancel</button>
        </>
      )}
      <span className="help">The same as closing its window.</span>
    </p>
  );
}
