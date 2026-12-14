# Campus Interviews: Interview Scheduling & Campus Security

A web app for running on-campus interviews end to end:

1. HR registers candidates and books their interview rounds into interviewers' free slots.
2. Security verifies each candidate's face and ID at the gate and checks them in.
3. Interviewers record each round's outcome.
4. Security sees who is still on campus after their interviews are done, gets an alert when someone overstays, and checks them out.

Everyone gets email updates with calendar invites. Candidate photos and ID documents are encrypted, and they are deleted automatically 15 days after the candidate's last round.

---

## Contents

- [Features at a glance](#features-at-a-glance)
- [Tech stack](#tech-stack)
- [Run it locally](#run-it-locally)
- [User guide](#user-guide)
  - [Signing in](#signing-in)
  - [Admin](#admin)
  - [HR](#hr)
  - [Interviewer](#interviewer)
  - [Security desk](#security-desk)
  - [How a candidate moves through the day](#how-a-candidate-moves-through-the-day)
  - [Emails and alerts](#emails-and-alerts)
- [Privacy and data retention](#privacy-and-data-retention)
- [Configuration](#configuration)
- [Project structure](#project-structure)
- [Testing](#testing)
- [Deployment](#deployment)

---

## Features at a glance

| Area | What it does |
|---|---|
| **Roles** | Four roles: Admin, HR, Interviewer and Security. Each sees only its own screens and data. |
| **Availability** | Interviewers publish interview slots (one at a time or in batches) in a week calendar or a list. The app blocks slots that overlap. |
| **Candidates** | HR registers candidates with a photo and an ID document. Recording the candidate's consent (India's DPDP Act) is required. |
| **Scheduling** | HR books, reschedules and cancels rounds. Two HR users can't book the same slot. |
| **Gate verification** | Guards compare a live photo and ID with what HR registered, then approve (check in) or reject. Works on a phone or tablet camera. |
| **Interview outcomes** | Interviewers mark each round Pass, Fail, Hold or No-show and add feedback. A Fail ends the remaining rounds automatically. |
| **Campus tracking** | "On campus now" and "Interview done, still on campus" lists, with an overstay flag and check-out. |
| **Notifications** | Booking, reschedule and cancellation emails with `.ics` calendar invites. Gate rejections are emailed to HR. Overstay alerts appear in-app. |
| **Dashboards** | HR: today's schedule, candidate statuses, gate rejections. Admin: users, settings, background-job health. |
| **Audit log** | Every action is recorded and searchable. Admins can export it to CSV. |
| **Data protection** | Files and personal details are encrypted. File links are private and expire quickly. Files are purged automatically after the retention period. |

---

## Tech stack

- **Frontend:** React 19, React Router and Vite
- **Backend:** Node.js 24 and Express 5, written in TypeScript and run with `tsx`
- **Database:** SQLite through Node's built-in `node:sqlite`. There is no database server to install.
- **Email:** nodemailer (SMTP), or a local outbox folder for development
- **Tests:** Vitest, supertest and Testing Library

---

## Run it locally

### Prerequisites

- **Node.js 24 or newer.** Check with `node --version`. The app uses the built-in `node:sqlite` module, which needs Node 24.
- npm, which comes with Node.
- A modern browser: Chrome, Edge, Firefox or Safari.

### Steps

```bash
# 1. Get the code
git clone <your-repo-url> campus-interviews
cd campus-interviews

# 2. Install dependencies
npm ci

# 3. Create a .env file with freshly generated encryption keys
npm run setup:env

# 4. Create the database and load demo data (users, slots, candidates)
npm run seed

# 5. Start the API and the web app together
npm run dev
```

Open **http://localhost:5173**. The web app runs on port 5173 and forwards `/api` calls to the API on port 3001.

### Demo accounts

The seed script creates one user for each role. The password for every account is **`Campus-Dev-2026!`**. To use a different one, set `SEED_PASSWORD` in `.env` before seeding.

| Role | Email |
|---|---|
| Admin | `admin@example.com` |
| HR | `hr@example.com` |
| Interviewer | `interviewer@example.com`, `interviewer2@example.com` |
| Security | `security@example.com` |

The seed also adds sample candidates in different stages, so every screen has something to show.

### Useful scripts

| Command | What it does |
|---|---|
| `npm run dev` | Runs the API (auto-restarts on changes) and the web app (hot reload) |
| `npm run seed` | Loads demo data into an empty database |
| `npm run db:reset` | Deletes the local database and files, then reseeds |
| `npm run migrate` | Applies database migrations. They also run automatically when the server starts. |
| `npm test` | Runs all tests once |
| `npm run test:watch` | Runs tests in watch mode |
| `npm run typecheck` | Type-checks the server and the client |
| `npm run build` | Builds the web app into `dist/client` |
| `npm start` | Runs the server without file watching. With `APP_ENV=production` it also serves the built web app. |

### Troubleshooting

- **`Cannot find module 'node:sqlite'`:** your Node version is too old. Install Node 24 or newer.
- **The server exits with a missing-key error:** run `npm run setup:env`, or fill in the four keys in `.env` (see [Configuration](#configuration)).
- **Port 5173 or 3001 is already in use:** stop the other process, or change `PORT` in `.env`.
- **The camera doesn't open on the security screen:** browsers allow the camera only on `https://` pages or on `localhost`. Use **Upload from device** instead, or open the app on `localhost`.
- **Where are the emails?** In development they are saved as files in `data/outbox/`. HR can also read them in the app under **Email outbox**.

---

## User guide

### Signing in

1. Open the app and sign in with your email and password.
2. If an admin created your account or reset your password, you'll be asked to choose a new password straight away. It must be at least 10 characters, and it can't be your email or a common password.
3. You land on your role's home page. The menu shows only the screens your role can use.

Good to know:
- You can change your password at any time under **Change password**.
- Sign out from the button in the top-right corner.
- You're signed out automatically after 60 minutes without activity.
- Five wrong passwords lock the account for 15 minutes. An admin can unlock it sooner.

---

### Admin

Admins manage people and settings. They do **not** see candidates' personal details or documents.

**Dashboard.** Shows the number of users per role, recent accounts, the current settings, background-job health (including when files were last purged) and the latest audit entries.

**Users**
- **Add a user:** choose **Users > New**, enter a name, email and role, and save. The app shows a temporary password once. Give it to the person; they must change it at first sign-in.
- **Edit:** change a user's name, email or role. This signs them out of every device.
- **Deactivate or reactivate:** a deactivated user can't sign in.
  - An interviewer can't be deactivated while they still have upcoming interviews. HR must move or cancel those first.
  - When an interviewer is deactivated, their unbooked future slots are cancelled automatically.
- **Reset password:** gives the user a new temporary password.
- **Unlock:** clears a lockout after too many wrong passwords.
- The app won't let you remove or demote the last admin.

**Settings**

| Setting | Default | Meaning |
|---|---|---|
| Overstay threshold | 15 min | How long after their last interview a candidate can stay before Security is alerted |
| Retention period | 15 days | How long after the last round photos and IDs are kept before they are deleted |
| Email sender name and address | | The "From" on every email the app sends |
| Email Security about overstays | Off | Also email overstay alerts, as well as showing them in the app |

**Audit log.** Search every recorded action by person, action, record type and ID, or date (with 24 h, 7 d and 30 d shortcuts). Click a row for full details, or a record ID for that record's history. Admins can **export to CSV** (up to 50,000 rows).

**Background jobs.** Shows the history of the automatic jobs (overstay checks, file purge, email sending) and how many emails are queued or failed.

---

### HR

HR runs the candidate pipeline.

**Dashboard (home)**
- **Today's schedule:** every round today, with interviewer and status.
- **Status tiles:** how many candidates are Scheduled, Checked in, Interview complete, Checked out or Rejected at gate. Click a tile to see those candidates.
- **Gate rejections:** recent rejections with the guard's reason. Open one to compare the registered photo and ID with the photos taken at the gate.
- Pick another date to see that day. The page refreshes every minute.

**Register a candidate** (**New candidate**)
1. Enter the name, email, phone and the position applied for.
2. **Read the consent notice to the candidate and record their consent.** File upload stays locked until consent is recorded.
3. Upload a **photo**, at least 200 × 200 px, as JPEG, PNG or WebP.
4. Choose the **ID type**: Aadhaar, PAN, Passport, Driving Licence, Voter ID or Other. Upload the **ID document** as an image or PDF.
   - **Aadhaar:** upload only a *masked* copy, showing just the last 4 digits, and tick the confirmation.
5. Save.
   - If a candidate with the same email or phone already exists, the app warns you. Confirm only if they really are different people.

**Find and manage candidates** (**Candidates**)
- **Search:** by name, position, email, phone, or the last 4 digits of the phone.
- **Filter and sort:** by status, position or the date of their next round.
- **Candidate page:** shows the profile, status, consent history, every round, gate verifications and the latest campus visit.
- **Edit details or replace the photo or ID:** you can't replace files while the candidate is on campus.
- **Withdraw consent:** cancels their scheduled rounds and deletes their photo and ID. Use this when a candidate asks for their data to be erased.

**Book a round**
1. On the candidate's page, choose **Book round**.
2. Pick a free slot. You can filter by interviewer and date.
3. Confirm. The candidate and the interviewer each get an email with a calendar invite. Rounds are numbered in order (Round 1, Round 2, and so on).

When you book, the app checks that:
- the slot is still free, and the candidate has no other round at the same time;
- round order makes sense: Round 2 can't come before Round 1;
- the candidate has a photo and ID on file and hasn't already failed a round.

If someone else books the slot first, you'll see *"This slot was just taken — pick another"*.

You can also start from a slot: **All slots > click a free slot > Book candidate**.

**Reschedule or cancel a round**
- **Reschedule:** pick a new slot. The old slot is freed, and everyone gets an updated invite. If the interviewer changes, the old interviewer gets a cancellation.
- **Cancel:** give a reason. The slot is freed and cancellation emails go out.

**All slots.** See and manage every interviewer's availability, the same way interviewers manage their own (see below).
- HR can also cancel a **booked** slot. That cancels the round in it too, after you confirm.

**Gate rejections.** The full list of candidates turned away at the gate, with reasons and photos.
- A candidate rejected today can only be rebooked for a later day.

**Audit log.** Read-only access to the action history.

**Email outbox** (development only). Preview every email the app has generated, including its calendar invite.

---

### Interviewer

**My availability**
- **Add a slot:** click empty time in the calendar, or use **New slot**.
  - Slots are 15 minutes to 8 hours long and start on 5-minute boundaries.
  - They must be in the future and at most 90 days ahead.
- **Add many slots at once:** tick **Repeat for multiple slots** and check the preview before saving.
- **Edit or cancel a free slot:** click it.
- **Booked slots:** you can only edit their notes. Ask HR if you need to move or cancel a booked interview.
- **Views:** switch between **Week** and **Day**, or **Calendar** and **List**. Filter by date and status. All times are shown in campus time.

**My rounds (home).** Three tabs:
- **Needs outcome:** rounds that have started but have no result yet. This tab opens first when it has anything in it.
- **Upcoming:** your future rounds, grouped by day.
- **Past:** the last 30 days.

Each row shows whether the candidate has been checked in at the gate.

**Recording an outcome**
1. When the round's start time arrives, choose **Complete**.
2. Pick a **result**, which is required:
   - **Pass:** the candidate continues to their next round, if there is one.
   - **Hold:** the decision is pending. If this was the last open round, the candidate's interviews count as complete.
   - **Fail:** the candidate's remaining rounds are **cancelled automatically** and their interviewers are told. The app asks you to confirm.
3. Add feedback, then save.

If the candidate didn't turn up, choose **No-show** instead (you can add a note).

**Corrections.** You can correct an outcome for **24 hours** after recording it. You must give a reason. After 24 hours, ask HR, who can override it.

**Candidate view.** You see the candidate's name, position, registered photo and round history. You don't see their contact details or ID document.

---

### Security desk

The security screens are built for phones and tablets: large buttons and a bottom tab bar.

**Today (home)**
- Lists the candidates scheduled today.
- Search by name, email, the last 4 digits of the phone, or ID.
- Each candidate has a button that matches their status: **Verify**, **Re-verify** or **View**.

**Verify a candidate at the gate**
1. Tap **Verify**. The screen shows HR's **registered photo and ID** on the left, and spaces for what you capture on the right.
2. Tap **Take** to capture a **live photo** of the candidate, then a photo of the **ID card** they show you.
   - The camera asks for permission the first time.
   - If the camera isn't available, use **Upload from device**.
3. Tap any image to enlarge it, or **Compare** to see registered and captured side by side.
4. Decide:
   - **Approve:** the candidate is checked in and appears in **On campus**.
   - **Reject:** choose a reason and confirm: face doesn't match, ID details don't match, no ID shown, ID damaged or suspicious, not scheduled, or other (explain in text). HR is emailed straight away.
     - **No ID presented:** only the live photo is needed.

The app won't let you verify someone who isn't scheduled today, is already checked in, or has already finished their interviews. Re-verifying someone rejected earlier today needs an extra confirmation.

**On campus.** Everyone currently checked in, with their check-in time.

**Done**
- Candidates whose interviews are finished but who haven't left yet.
- Shows how long it has been since they finished. Anyone past the overstay threshold (15 minutes by default) is flagged red and listed first.

**Check-out**
- Tap **Check out** when the candidate leaves.
- **Early check-out:** if their interviews aren't finished, you must confirm and add a short note.

**Alerts**
- The **Alerts** tab badge shows unacknowledged overstay alerts. Each overstaying visitor raises one alert.
- Tap **Acknowledge** once you've dealt with it. Checking the candidate out also closes the alert.

The lists refresh every 30 seconds. If you lose connection, a banner tells you the data may be out of date.

---

### How a candidate moves through the day

```
 Registered ──HR books rounds──▶ SCHEDULED
                                    │
             guard rejects ◀────────┤ guard approves
                   │                ▼
          REJECTED_AT_GATE      CHECKED_IN
                                    │  last round done, or a FAIL partway
                                    ▼
                           INTERVIEW_COMPLETE ──(overstay alert after 15 min)
                                    │  guard checks out
                                    ▼
                               CHECKED_OUT
```

The status is worked out automatically from the rounds, the gate verification and the campus visit, so nobody sets it by hand.

### Emails and alerts

| When | Who is told |
|---|---|
| Round booked | Candidate and interviewer, with a calendar invite |
| Round rescheduled | Candidate and interviewer, with an updated invite. The old interviewer gets a cancellation if the interviewer changed. |
| Round cancelled by HR | Candidate and interviewer, with a cancellation invite |
| Rounds auto-cancelled after a Fail | Interviewer only; HR tells the candidate |
| Candidate rejected at the gate | The HR user who registered them, plus the HR inbox |
| Candidate overstays | In-app alert for Security, plus an optional email if enabled in Settings |

Emails that fail to send are retried automatically with increasing delays.

---

## Privacy and data retention

- **Consent first:** photos and IDs can't be uploaded until the candidate's consent is recorded. The exact consent text is stored with each record.
- **Encryption:** photos, ID documents, and candidates' email addresses and phone numbers are encrypted at rest.
- **Private files:** files are never public. Each view uses a link that is valid for a few minutes and is issued only to roles allowed to see that file. Every view is logged.
- **Least access:** interviewers never see ID documents or contact details. Admins see no candidate data at all.
- **Automatic deletion:** every night the app deletes photos and IDs (registered and gate captures) once **15 days** (configurable) have passed since the candidate's last round. The records and the audit trail are kept.
- **Audit trail:** sign-ins, changes, file views, gate decisions and deletions are all recorded. The log can only be added to, never edited.

---

## Configuration

Settings come from environment variables in `.env`. `npm run setup:env` creates the file from [.env.example](.env.example).

| Variable | Purpose |
|---|---|
| `APP_ENV` | `development` or `production` |
| `PORT` | API port (default `3001`) |
| `APP_BASE_URL` | Public URL of the app, used in email links |
| `DATABASE_PATH`, `STORAGE_DIR` | Where the SQLite file and the encrypted uploads are stored |
| `FILE_ENCRYPTION_KEY`, `PII_ENCRYPTION_KEY`, `BLIND_INDEX_KEY`, `URL_SIGNING_SECRET` | 32-byte secrets. **Keep them safe and backed up:** if they are lost, the encrypted data can't be read. |
| `COOKIE_SECURE` | `true` when served over HTTPS |
| `SESSION_IDLE_MINUTES`, `SESSION_ABSOLUTE_HOURS` | Session lifetime |
| `EMAIL_TRANSPORT` | `log` writes emails to `EMAIL_OUTBOX_DIR` (default `data/outbox`); `smtp` sends them |
| `SMTP_URL` (or `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`) | SMTP server |
| `EMAIL_FROM` | Sender used until an admin sets one in Settings |
| `ENABLE_DEV_ENDPOINTS` | Development-only helpers such as moving the app clock and running jobs on demand. Always off in production. |

**Never commit `.env`.** It is already listed in `.gitignore`.

---

## Project structure

```
client/                 React app (Vite)
  src/app/              App shell, navigation, shared UI components, styles
  src/core/             API client, auth context, module contract
  src/modules/<name>/   Screens for each feature module
server/
  db/migrations/        SQL migrations (applied automatically on start)
  src/core/             Database, audit, auth/sessions, encryption, file storage, events, state machine
  src/modules/<name>/   API routes and logic for each feature module
  src/scripts/          seed, migrate, setup-env, create-admin
  src/__tests__/        End-to-end tests across modules
shared/                 Code shared by server and client: enums, permission matrix, time helpers, candidate state
specs/                  Functional specifications for each module
deploy/                 Production scripts for Windows (no Docker)
Dockerfile, docker-compose.yml   Container deployment (optional)
```

The feature modules are `auth` (users and settings), `slots` (availability), `candidates` (registration and scheduling), `interviewer`, `security`, `notifications` (emails, alerts and jobs) and `dashboards` (dashboards and audit log). The design behind each one is in [specs/](specs/).

---

## Testing

```bash
npm test             # all server and client tests
npm run typecheck    # server and client type-checks
```

The suite includes [server/src/__tests__/e2e.test.ts](server/src/__tests__/e2e.test.ts), which drives the real API through four scenarios:
- **Happy path:** book, check in, complete both rounds, overstay alert, check out.
- **Gate rejection:** the rejection is logged and HR is emailed.
- **Retention purge:** files are deleted after 15 days and records are kept.
- **Permissions:** a role-by-role matrix.

On some Windows machines, Vitest workers occasionally crash when test files run in parallel. If that happens, run `npx vitest run --no-file-parallelism`.

---

## Deployment

The app is one Node process that serves both the API and the built web app. It needs a **persistent disk** for the SQLite database and the uploaded files, so serverless hosts won't work.

- **Windows machine, no Docker:** run `deploy\deploy.ps1`. See [deploy/README.md](deploy/README.md) for starting, backups, restore, first admin, network access and HTTPS notes.
- **Docker:** copy `.env.docker.example` to `.env.docker`, fill in the keys, then run `docker compose up -d --build`. The app is then at http://localhost:8080, with its data in a named volume.

**Creating the first admin in production** (the demo seed refuses to run there):

```bash
npx tsx server/src/scripts/create-admin.ts --email you@company.com --name "Your Name"
```

This prints a one-time temporary password. You'll set your own at first sign-in.

> The security-desk camera needs the app to be served over **HTTPS** (or opened on `localhost`). Over plain HTTP, guards can still use **Upload from device**.
