// Calling hours for the browser tests. The Calling screen warns, and asks before dialing, when it's outside your
// calling hours where the lead is, so a run in the evening would see that on every lead. The tests open every hour
// first, and the calling-hours test sets them by hand.

/** Sets your calling hours (in the lead's own time) through the API, with the access link the server printed. */
export async function setCallingHours(launchUrl: string, from_hour: number, to_hour: number) {
  const u = new URL(launchUrl);
  const headers = { cookie: `mpcrm_session=${u.searchParams.get('t')}`, origin: u.origin, 'content-type': 'application/json' };
  const r = await fetch(`${u.origin}/api/settings/calling`, { headers });
  if (!r.ok) throw new Error(`reading calling settings: ${r.status}`);
  const { settings } = (await r.json()) as { settings: Record<string, unknown> };
  const put = await fetch(`${u.origin}/api/settings/calling`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ ...settings, best_time: { ...(settings.best_time as object), from_hour, to_hour } }),
  });
  if (!put.ok) throw new Error(`saving calling hours: ${put.status} ${await put.text()}`);
}

/** Every hour of the day is a calling hour. */
export const openAllHours = (launchUrl: string) => setCallingHours(launchUrl, 0, 24);
