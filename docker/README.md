# Running LanceroCRM in Docker on a home server

For one person opening the CRM from their own computers and phone over Tailscale. The server still listens only on the
host's 127.0.0.1; Tailscale Serve on the host gives it an HTTPS address on your tailnet (HTTPS is what lets the browser
use the microphone for calls). Nothing is opened to your home network or the internet.

## Once

1. Install Docker Engine and its compose plugin, and Tailscale. In the Tailscale admin console turn on MagicDNS and
   HTTPS certificates.
2. Make the data and backup folders, owned by the container's user (uid 1000):
   ```
   sudo mkdir -p /srv/lancero/data /srv/lancero/backups
   sudo chown 1000:1000 /srv/lancero/data /srv/lancero/backups
   sudo chmod 700 /srv/lancero/data /srv/lancero/backups
   ```
   Keep `data` on this computer's own disk. Never put it in Syncthing, a network share or a synced folder: SQLite can
   be corrupted that way.
3. Next to `compose.yaml`, make a `.env` file (it isn't committed):
   ```
   MPCRM_PUBLIC_URL=https://crm-host.tail1234.ts.net
   TZ=America/Chicago
   ```
   `MPCRM_PUBLIC_URL` is this computer's name on your tailnet (`tailscale status`, or the admin console), with
   `https://` and nothing after the name.
4. To bring your data over, stop the CRM where it runs now, then copy its whole `Data` folder (`crm.sqlite` and any
   `crm.sqlite-wal`/`-shm`, `secrets.json`, `access-token`, `imports/`, `recordings/`) into `/srv/lancero/data` and
   `chown -R 1000:1000` it. Only ever run one copy of the CRM on the same data.

## Start

```
docker compose up -d --build
sudo tailscale serve --bg --https=443 http://127.0.0.1:5170
docker compose logs crm | grep Open:
```

Open that link once on each device (it signs the browser in for a year). It holds your access token, so don't share it.
`docker compose exec crm node dist/server/cli.js rotate-token`, then `docker compose restart crm`, makes a new token and
signs every browser out.

## Day to day

- Backups: every night at 11:30 PM (`TZ`), and on start when a night was missed, into `/srv/lancero/backups`. Copy
  them off this computer too. `MPCRM_BACKUP_AGE_RECIPIENT=age1...` in `.env` encrypts them.
- A backup by hand: `docker compose exec crm node dist/server/cli.js backup`.
- Update: `git pull`, make a backup, then `docker compose up -d --build`. The Update button in Settings → App doesn't
  apply to Docker.
- Stop: `docker compose stop` (the server closes the database cleanly).
- Scanned lead pages with a local model: Settings → Imports → "Local model or another provider", base URL
  `http://<ai-box>:11434/v1`. `pdftoppm` is in the image.
