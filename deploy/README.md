# Running Campus Interviews in production (Windows, no Docker)

The app is one Node.js process. It serves the API and the built web app on one port (default **8080**). Its data lives in this folder:

| Path | What it holds |
|---|---|
| `.env` | Configuration and the **encryption keys**. Back it up separately. If the keys are lost, the encrypted photos, ID documents and personal details can never be read again. |
| `data/app.db` | The SQLite database |
| `data/outbox/` | Emails (when `EMAIL_TRANSPORT=log`) |
| `storage/` | Candidate photos and ID documents, encrypted |
| `backups/` | Daily snapshots, the last 14 kept |
| `logs/` | `server.log` and `backup.log` |

## Everyday operation

**Start the server.** It starts by itself when you log in to Windows. To start it by hand:
`powershell -ExecutionPolicy Bypass -File run-server.ps1`

The script restarts the server if it crashes.

**Stop the server.** End the `powershell` process that runs `run-server.ps1`, then end its `node` child. You can do both in Task Manager.

**Back up now.** `powershell -ExecutionPolicy Bypass -File backup.ps1`

This also runs every day at 21:00 as the "InterviewApp Backup" scheduled task.

**Restore a backup.**
1. Stop the server.
2. Copy `backups/<stamp>/app.db` to `data/app.db`.
3. Copy `backups/<stamp>/storage` to `storage/`.
4. Make sure `.env` has the same keys as `backups/<stamp>/env.backup`.
5. Start the server again.

**First admin account.** Run this once:
`node node_modules/tsx/dist/cli.mjs server/src/scripts/create-admin.ts --email you@company.com --name "Your Name"`

It prints a temporary password. You must change it when you first log in, and then you add every other user from **Admin > Users**.

**Update to a new version.** From the project folder, run:
`powershell -ExecutionPolicy Bypass -File deploy\deploy.ps1`

The script replaces the code and keeps your data and `.env`. Restart the server afterwards. Database migrations run automatically when the server starts.

## Letting other people on the network use it

1. Allow the port through Windows Firewall. This needs admin rights:
   `netsh advfirewall firewall add rule name="InterviewApp" dir=in action=allow protocol=TCP localport=8080 profile=domain,private`
2. Set `APP_BASE_URL=http://<this-PC-name-or-IP>:8080` in `.env`, so links in emails work, then restart the server.
3. **Camera at the security desk.** Browsers only allow the camera on HTTPS pages, or on `localhost`. Over plain HTTP on the network, guards can still use **Upload from device**, which opens the tablet's camera app. For the live in-page camera, put the app behind HTTPS and set `COOKIE_SECURE=true`.

## Real email

In `.env`, set `EMAIL_TRANSPORT=smtp` and `SMTP_URL=smtp://user:pass@host:587`, then restart the server. The sender name and address are set in **Admin > Settings**.

## Limits

- The app is only available while this PC is on and someone is logged in.
- It handles candidate personal data (DPDP). Keep it on the internal network. Do not expose it to the internet without HTTPS and approval from your security team.
