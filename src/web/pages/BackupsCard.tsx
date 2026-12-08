import { useEffect, useState } from 'react';
import { api, fmtDateTime } from '../api';
import { useApp } from '../App';

// Settings → Backups and export: back up now, the weekly restore check, the backups kept, and exporting your data.

/** Backups listed before "Show all": the app keeps up to 30 on disk, so the full list stays a click away. */
const SHOWN_BACKUPS = 5;

interface BackupFolder { folder: string; saved: string | null; default_folder: string; relative_to: string; set_outside: boolean }

export function BackupsCard() {
  const { toast } = useApp();
  const [backups, setBackups] = useState<{ file: string; bytes: number; created_at: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [all, setAll] = useState(false);
  const [check, setCheck] = useState<{ at: string; file: string | null; ok: boolean | null; message: string } | null>(null);
  useEffect(() => void api.get<typeof check>('/backups/check').then(setCheck).catch(() => {}), []); // only a status line; the backup buttons still work
  const checkNow = async () => {
    setBusy(true);
    try {
      setCheck(await api.post<typeof check>('/backups/check', {}));
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const load = () => api.get<typeof backups>('/backups').then(setBackups);
  useEffect(() => void load(), []);

  const [folder, setFolder] = useState<BackupFolder | null>(null);
  const [typed, setTyped] = useState('');
  useEffect(() => {
    api.get<BackupFolder>('/backups/folder')
      .then((f) => { setFolder(f); setTyped(f.saved ?? ''); })
      .catch((e: Error) => toast(`Couldn't read the backup folder: ${e.message}`, 'error'));
  }, [toast]);
  const saveFolder = async (value: string) => {
    setBusy(true);
    try {
      const f = await api.put<BackupFolder>('/backups/folder', { folder: value });
      setFolder(f);
      setTyped(f.saved ?? '');
      toast(`Backups now go to ${f.folder}`);
      await load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const backupNow = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ file: string; bytes: number }>('/backups', {});
      toast(`Backup saved and verified: ${r.file}`);
      await load();
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card" id="backups">
      <h2>Backups</h2>
      <p className="help">
        Backups are verified copies of the whole database, saved in {folder?.folder ?? 'your backup folder'}. A backup runs every night at 11:30 PM while the app is running (in the desktop app, or once installed with scripts/install.sh on Linux), and before every update.
        To restore one, follow "Backups and restore" in the README. The current database is kept aside, not deleted.
      </p>
      <h3>Where backups go</h3>
      {folder?.set_outside ? (
        <p className="help">This is set outside the app (MPCRM_BACKUP_DIR), so it can't be changed here.</p>
      ) : (
        <>
          <form className="row" onSubmit={(e) => { e.preventDefault(); void saveFolder(typed); }}>
            <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={folder?.default_folder ?? ''}
              aria-label="Backup folder" style={{ flex: 1, minWidth: 240 }} />
            <button className="btn" type="submit" disabled={busy || !folder || typed.trim() === (folder.saved ?? '')}>Save folder</button>
            {folder?.saved && <button className="btn" type="button" disabled={busy} onClick={() => void saveFolder('')}>Use the default</button>}
          </form>
          <p className="help">
            A full path (like D:\CRM Backups or a Google Drive, Dropbox or USB folder), ~ for your home folder, or a
            path relative to {folder?.relative_to ?? 'the CRM folder'} (like Backups or ../CRM Backups). Leave it empty for
            the default, {folder?.default_folder}. Backups already made stay where they are.
          </p>
        </>
      )}
      <div className="row">
        <button className="btn primary" onClick={backupNow} disabled={busy}>Back up now</button>
        <button className="btn" onClick={checkNow} disabled={busy || !backups.length}>Check the newest backup restores</button>
      </div>
      <p className={check?.ok === false ? 'warn' : 'help'} aria-label="Restore check">
        {check
          ? <>Restore check {fmtDateTime(check.at)}{check.file ? ` (${check.file})` : ''}: {check.ok ? '✓ ' : ''}{check.message}</>
          : 'Once a week the app restores the newest backup into a scratch copy to make sure it works. It hasn\'t run yet.'}
      </p>
      <table className="grid" style={{ marginTop: 10 }}>
        <thead><tr><th>File</th><th>Created</th><th>Size</th></tr></thead>
        <tbody>
          {/* Newest first, so the short list is the backups you'd want. */}
          {[...backups].sort((x, y) => y.created_at.localeCompare(x.created_at)).slice(0, all ? undefined : SHOWN_BACKUPS).map((b) => <tr key={b.file}><td>{b.file}</td><td>{fmtDateTime(b.created_at)}</td><td>{(b.bytes / 1024).toFixed(0)} KB</td></tr>)}
        </tbody>
      </table>
      {backups.length === 0 && <div className="empty">No backups yet.</div>}
      {backups.length > SHOWN_BACKUPS && (
        <button className="btn small" style={{ marginTop: 6 }} onClick={() => setAll((v) => !v)}>
          {all ? `Show the newest ${SHOWN_BACKUPS}` : `Show all ${backups.length}`}
        </button>
      )}
    </div>
  );
}

/** Settings → Backups: your setup (not your leads) as one file, to keep or to load on another computer. */
export function SetupCard() {
  const { toast, reloadMeta } = useApp();
  const [busy, setBusy] = useState(false);
  const load = async (file: File | undefined) => {
    if (!file) return;
    if (!window.confirm(`Load the setup in "${file.name}"? Your smart lists, buttons, rules, tag shortcuts, funnel steps, calling settings and report layouts are replaced by the file's. Tags and fields are added; nothing is deleted, and leads and calls stay as they are.`)) return;
    setBusy(true);
    try {
      let body: unknown;
      try {
        body = JSON.parse(await file.text());
      } catch {
        throw new Error("that file isn't a setup file");
      }
      const r = await api.post<{ tags_added: number; fields_added: number }>('/setup', body);
      await reloadMeta();
      toast(`Setup loaded: ${r.tags_added} new tag${r.tags_added === 1 ? '' : 's'}, ${r.fields_added} new field${r.fields_added === 1 ? '' : 's'}`);
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card" id="setup-file">
      <h2>Your setup</h2>
      <p className="help">
        Everything you've set up, as one file: tags, fields, smart lists, buttons, rules, tag shortcuts, funnel steps, calling
        settings and report layouts. No leads, calls or keys. Save it to keep a copy, or load it on another computer.
        Loading one checks it all first: if anything in it doesn't work here, nothing changes and you're told what.
      </p>
      <div className="row">
        <a className="btn" href="/api/setup/file">Save my setup</a>
        <label className="btn">
          Load a setup…
          <input type="file" accept=".json,application/json" hidden disabled={busy} aria-label="Load a setup file"
            onChange={(e) => { void load(e.target.files?.[0]); e.target.value = ''; }} />
        </label>
      </div>
    </div>
  );
}

const EXPORT_TABLES = [
  ['leads', 'Leads'], ['calls', 'Calls'], ['outcomes', 'Outcomes (every change)'], ['events', 'Raw call events'], ['notes', 'Notes'],
  ['batches', 'Import batches'], ['import_rows', 'Imported rows (incl. rejected)'], ['numbers', 'Caller ID numbers'],
] as const;

/** Settings → Backups and export: every table as CSV or Excel, and the full dump. */
export function ExportCard() {
  const [health, setHealth] = useState(false);
  const h = health ? '?health=1' : '';
  return (
    <div className="card" id="export">
      <h2>Export</h2>
      <label className="row">
        <input type="checkbox" checked={health} onChange={(e) => setHealth(e.target.checked)} />
        Include health and tobacco fields (leave off unless you need them; exported files are not encrypted)
      </label>
      <div className="row" style={{ marginTop: 10 }}>
        <a className="btn primary" href={`/api/export/all.xlsx${h}`}>Everything (Excel, one sheet per table)</a>
        <a className="btn" href="/api/export/dump.json" title="Every table, every column, including health fields">Full JSON dump</a>
      </div>
      <table className="grid" style={{ marginTop: 10 }}>
        <tbody>
          {EXPORT_TABLES.map(([k, label]) => (
            <tr key={k}><td>{label}</td><td><a href={`/api/export/${k}.csv${h}`}>CSV</a></td><td><a href={`/api/export/${k}.xlsx${h}`}>Excel</a></td></tr>
          ))}
        </tbody>
      </table>
      <p className="help">The full JSON dump always includes every field. Treat it like the database itself.</p>
    </div>
  );
}
