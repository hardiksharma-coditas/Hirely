# Interview Scheduling & Campus Security Tool — Tasks

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md`
Specs for each module live in [`specs/`](specs/). Cross-module decisions and all open questions: [specs/README.md](specs/README.md).

Status key: `[ ]` todo · `[~]` in progress · `[x]` done

---

## Modules

| # | Module | Spec | Delivery phase |
|---|---|---|---|
| M0 | Foundation: data model, file storage, audit service, candidate state | [specs/00-foundation.md](specs/00-foundation.md) | 1–2 |
| M1 | Auth, roles, user management | [specs/01-auth-and-users.md](specs/01-auth-and-users.md) | 1 |
| M2 | Interviewer availability (slots) | [specs/02-availability-slots.md](specs/02-availability-slots.md) | 2 |
| M3 | Candidates and scheduling (HR) | [specs/03-candidates-and-scheduling.md](specs/03-candidates-and-scheduling.md) | 2 |
| M4 | Interviewer workflow | [specs/04-interviewer-workflow.md](specs/04-interviewer-workflow.md) | 2 |
| M5 | Security desk | [specs/05-security-desk.md](specs/05-security-desk.md) | 3 |
| M6 | Notifications and background jobs | [specs/06-notifications-and-jobs.md](specs/06-notifications-and-jobs.md) | 4 |
| M7 | Dashboards and audit log viewer | [specs/07-dashboards-and-audit.md](specs/07-dashboards-and-audit.md) | 5 |

---

## M0 — Foundation
- [x] T0.1 Decide the tech stack and hosting (open item)
- [x] T0.2 Set up the project skeleton, environments, config and secrets handling
- [x] T0.3 Define the database schema and migrations for User, Candidate, Slot, InterviewRound, Verification, CampusVisit, AuditLog, Settings
- [x] T0.4 Implement the derived candidate state (`SCHEDULED → CHECKED_IN → INTERVIEW_COMPLETE → CHECKED_OUT`, `REJECTED_AT_GATE`)
- [x] T0.5 Private file storage for photos and IDs: no public URLs, short-lived signed links, access checked per role
- [x] T0.6 Encrypt sensitive data at rest (files and PII columns)
- [x] T0.7 Audit log service that every module calls (actor, action, entity, timestamp)
- [x] T0.8 Seed script: one user per role and sample data

## M1 — Auth, roles, user management
- [x] T1.1 Login, logout, session handling, password storage
- [x] T1.2 Role-based access control for routes and APIs (ADMIN, HR, INTERVIEWER, SECURITY)
- [x] T1.3 Admin: create, edit, deactivate users and assign roles
- [x] T1.4 Admin: settings screen (overstay threshold, retention days, email sender)
- [x] T1.5 Tests: each role is blocked from the other roles' screens and APIs

## M2 — Interviewer availability
- [x] T2.1 Slot CRUD API (create, edit, cancel), with overlap validation per interviewer
- [x] T2.2 Interviewers manage their own slots; HR manages anyone's slots
- [x] T2.3 Calendar and list view of slots, filtered by interviewer, date and status
- [x] T2.4 Rules for editing or cancelling a BOOKED slot (block it, or cascade to the round)

## M3 — Candidates and scheduling (HR)
- [x] T3.1 Create and edit candidates, with photo and ID document upload and the ID type
- [x] T3.2 Show DPDP consent text and record the consent when the photo and ID are collected
- [x] T3.3 Book a round into a FREE slot (round number, slot set to BOOKED)
- [x] T3.4 Reschedule a round (old slot freed, new slot booked)
- [x] T3.5 Cancel a round (slot freed)
- [x] T3.6 Send a booking or change event to notifications (M6)
- [x] T3.7 Candidate list and detail screens with the derived status

## M4 — Interviewer workflow
- [x] T4.1 "My upcoming rounds" screen
- [x] T4.2 Candidate detail view, read-only for interviewers
- [x] T4.3 Mark a round COMPLETED with a result (PASS / FAIL / HOLD) and feedback
- [x] T4.4 Mark a round NO_SHOW
- [x] T4.5 Candidate completion logic: last round done, or rejected (FAIL) partway → INTERVIEW_COMPLETE, with the completion timestamp recorded

## M5 — Security desk
- [x] T5.1 Search today's scheduled candidates
- [x] T5.2 Verify screen: camera capture or upload of the live photo and the ID, shown side by side with HR's registered photo and ID
- [x] T5.3 Approve → Verification APPROVED and a CampusVisit check-in
- [x] T5.4 Reject → Verification REJECTED with a reason and photos, HR notified
- [x] T5.5 "On campus now" list
- [x] T5.6 "Interview done, still on campus" list with time since completion and the overstay flag
- [x] T5.7 Check-out action
- [x] T5.8 Responsive layout for tablet and phone, camera permissions

## M6 — Notifications and background jobs
- [x] T6.1 Choose an email provider and sender address (open item)
- [x] T6.2 Email service plus templates: slot booked, rescheduled, cancelled (to the candidate and the interviewer)
- [x] T6.3 Decide whether to attach a calendar invite (.ics) (open item)
- [x] T6.4 Gate rejection email to HR
- [x] T6.5 Overstay checker job (about every minute), alerting each visit only once
- [x] T6.6 In-app alerts for security; decide whether email or SMS is also needed (open item)
- [x] T6.7 Daily retention purge: delete photo and ID files more than 15 days after the last round, and keep the log rows
- [x] T6.8 Job scheduling, retries and idempotency

## M7 — Dashboards and audit log viewer
- [x] T7.1 HR dashboard: today's schedule, candidate statuses, gate rejections
- [x] T7.2 Admin dashboard: users, settings
- [x] T7.3 Audit log viewer with filters (actor, action, entity, date)
- [x] T7.4 UI polish and consistency pass

## Verification (end to end)
- [x] V1 Happy path: HR books 2 rounds → security approves → shows in "On campus" → both rounds completed → shows in "Interview done, still on campus" → alert after 15 minutes → check-out removes the candidate from both lists
- [x] V2 Reject path: the guard rejects → a log entry is created and HR gets an email
- [x] V3 Retention: clock moved forward 15 days → files purged, log rows kept
- [x] V4 Permissions matrix: every role is denied the other roles' screens and APIs

## Open items (blocking specific tasks)
- [x] O1 Tech stack and hosting → T0.1 — **Decided:** TypeScript; Express API + React (Vite) SPA; SQLite (`node:sqlite`); Vitest + supertest. Hosting: this Windows machine, plain Node 24 (no Docker) — see `deploy/README.md`. Docker files kept for a future server.
- [x] O2 Email provider and sender → T6.1 — **Decided:** pluggable transport. Dev writes emails to a local outbox folder; SMTP (nodemailer) is used when configured. The sender address/name comes from Admin Settings.
- [x] O3 Overstay alert channel → T6.6 — **Decided:** in-app alert on the security desk, plus optional email to security (toggle in Admin Settings). No SMS.
- [x] O4 Calendar invite (.ics) on booking emails → T6.3 — **Decided:** yes. Attach .ics to booked/rescheduled emails, and a cancel .ics to cancellation emails.

## Status (2026-12-14)
All tasks done. 351 tests pass (31 files, including the `server/src/__tests__/e2e.test.ts` checks V1–V4). The server and client typechecks are clean.

Deployed to `%USERPROFILE%\InterviewApp` and served at http://localhost:8080:
- The server starts at logon and restarts itself if it crashes.
- A daily backup runs at 21:00.

Known follow-ups (not blocking):
- Live camera on guard tablets needs HTTPS. Over plain HTTP on the network, guards use "Upload from device" instead.
- The seed script creates demo users without a forced password change.
- Retrying failed core events uses a fixed 60 s delay rather than backoff.
