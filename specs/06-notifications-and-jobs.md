# M6 — Notifications and Background Jobs

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` · Tasks: T6.1–T6.8 in [`../tasks.md`](../tasks.md) · Delivery phase 4

---

## 1. Purpose & scope

M6 tells people about events and runs the time-based rules. It never changes scheduling, verification or interview state itself, apart from the fields listed in §3.

**In scope**
- A provider-agnostic **email service**, backed by an outbox with retries.
- **Email templates**: round booked, rescheduled or cancelled (to the candidate and the interviewer), gate rejection (to HR), and an optional overstay email (to security).
- An optional **.ics calendar attachment** on booking emails (open item O4).
- **In-app alerts** for security (overstay), with acknowledgement.
- **Overstay checker job** (about every 60 s): alerts once per CampusVisit.
- **Retention purge job** (daily): deletes photo and ID files once the retention period has passed, keeps the DB and log rows, and marks the files purged.
- **Job infrastructure**: scheduling, single-runner locks, retries, idempotency, an injectable clock, and job run history.

**Out of scope**
- SMS. It can be added later as another channel (see O3).
- Producing domain events. M3, M4 and M5 do that.
- Viewing notifications and job history in a UI. M7 may show them; M6 only exposes the data.
- Push notifications to mobile devices.

## 2. Dependencies

| Depends on | What M6 needs |
|---|---|
| M0 Foundation | Tables: User, Candidate, Slot, InterviewRound, Verification, CampusVisit, AuditLog, Settings. The **file storage service** (`delete(fileRef)`, which succeeds if the file is already gone). The **audit service** (`audit.record(actor, action, entity, details)`), with a `SYSTEM` actor allowed. The transaction helper. |
| M1 Auth | Role checks on alert endpoints (SECURITY reads/acks overstay alerts; ADMIN reads everything). The Settings screen (T1.4) edits the keys in §3.5. |
| M3 Scheduling | Emits `round.booked`, `round.rescheduled`, `round.cancelled` (§4). |
| M4 Interviewer | Emits `candidate.interview_completed`. Persists `Candidate.interview_completed_at` (T4.5); the overstay job reads this column. |
| M5 Security desk | Emits `gate.rejected` and `visit.checked_out`. Shows the overstay flag and the alert banner, using the M6 alert API. |
| Email provider (O2) | Any provider reached through the `EmailSender` port (§5.1). |

## 3. Data additions

M0 owns the schema. These are the tables and columns M6 asks M0 to add, under the plan's naming.

### 3.1 `DomainEvent` (transactional outbox)
Producers insert an event **in the same DB transaction** as their state change, by calling `events.publish(type, payload)`. M6 owns the dispatcher that reads this table.

| Column | Notes |
|---|---|
| id | UUID; this is the `event_id` |
| type | e.g. `round.booked` |
| schema_version | int, starts at 1 |
| payload | JSON (§4) |
| actor_user_id | nullable (SYSTEM) |
| occurred_at | UTC |
| status | `PENDING` / `DISPATCHED` / `FAILED` |
| attempts, next_attempt_at, last_error | retry bookkeeping for dispatch |
| dispatched_at | UTC |

### 3.2 `Notification` (one row per message per recipient)
| Column | Notes |
|---|---|
| id | UUID; also sent to the provider as its idempotency key, where the provider supports one |
| event_id | FK to DomainEvent (null for job-originated messages) |
| channel | `EMAIL` (SMS reserved) |
| template_key | §5 |
| recipient_user_id | nullable (candidates are not Users) |
| recipient_address | email, captured when the row is created |
| candidate_id, round_id | nullable; used for ordering and lookup |
| variables | JSON snapshot of the template variables |
| attachments | JSON (e.g. the .ics spec), nullable |
| dedupe_key | **UNIQUE** = `event_id:template_key:recipient_address` (or `overstay:visit_id:recipient` for job emails) |
| status | `PENDING` / `SENDING` / `SENT` / `FAILED` (will retry) / `DEAD` / `SUPPRESSED` |
| attempts, next_attempt_at, locked_until, last_error | |
| provider_message_id, sent_at, created_at | |

### 3.3 `InAppAlert`
| Column | Notes |
|---|---|
| id | UUID |
| type | `OVERSTAY` (extensible) |
| audience_role | `SECURITY` |
| candidate_id, campus_visit_id | FKs |
| title, body | rendered text; no photos |
| data | JSON (minutes over, completed_at, …) |
| dedupe_key | **UNIQUE** = `OVERSTAY:{campus_visit_id}` |
| created_at | |
| acknowledged_at, acknowledged_by | nullable |
| resolved_at, resolved_reason | set on check-out (`CHECKED_OUT`) |

### 3.4 Job infrastructure
- **`JobLock`**: job_name (PK), owner_id, locked_until. This is a lease lock, so only one instance runs a given job at a time.
- **`JobRun`**: id, job_name, started_at, finished_at, status (`SUCCESS` / `PARTIAL` / `FAILED`), counts JSON, error.
- **`ProcessedEvent`**: (consumer, event_id) PK. Lets each consumer skip events it has already handled.

### 3.5 Columns on existing entities and Settings keys
| Entity.column | Owner | Purpose |
|---|---|---|
| `CampusVisit.overstay_alert_sent_at` | M0 (already in plan) | The "alerted once" marker |
| `Candidate.interview_completed_at` | M0/M4 | Anchor for the overstay rule |
| `Candidate.files_purged_at` | M0, set by M6 | Registered photo and ID file deleted |
| `Verification.files_purged_at` | M0, set by M6 | Gate live photo and ID photo deleted |
| `InterviewRound.calendar_sequence` | M0, set by M6 | .ics SEQUENCE counter (only if O4 = yes) |

When a file is purged, the file reference column is set to null or kept as a tombstone. The `*_files_purged_at` marker is what the UI checks to show "File deleted per retention policy".

| Settings key | Default | Used by |
|---|---|---|
| `overstay_threshold_minutes` | 15 | overstay job |
| `overstay_check_interval_seconds` | 60 | scheduler |
| `overstay_email_enabled` | false | overstay job (O3) |
| `security_alert_email` | empty, meaning all active SECURITY users | overstay email |
| `retention_days` | 15 | purge job |
| `purge_run_time_local` | `02:00` | scheduler |
| `app_timezone` | `Asia/Kolkata` | rendering, daily schedule |
| `email_sender_address`, `email_sender_name` | from env (O2) | email service |
| `email_reply_to` | empty | email service |
| `hr_rejection_recipients` | empty, meaning all active HR users | gate rejection email |
| `notification_max_attempts` | 8 | retries |
| `attach_ics` | false | booking emails (O4) |
| `app_base_url` | from env | links in emails |

Settings are read at the **start of each job run or dispatch**, never cached across runs, so an admin change takes effect on the next tick.

## 4. Consumed event contracts

**Envelope (all events)**
```
{ event_id: UUID, type: string, schema_version: 1, occurred_at: UTC ISO-8601,
  actor_user_id: UUID|null, payload: {...} }
```
Rules:
- All times are UTC ISO-8601.
- Producers must publish **inside the same transaction** as the state change (outbox).
- Consumers are idempotent on `event_id`.
- Fields may be added without a version bump. Removing or renaming a field needs `schema_version + 1`.

`SlotRef = { slot_id, interviewer_user_id, interviewer_name, interviewer_email, start_at, end_at }`
`CandidateRef = { candidate_id, name, email, position }`

| Type | Producer | Payload | M6 reaction |
|---|---|---|---|
| `round.booked` | M3 (T3.3) | `{ round_id, round_number, candidate: CandidateRef, slot: SlotRef }` | `ROUND_BOOKED_CANDIDATE` and `ROUND_BOOKED_INTERVIEWER` |
| `round.rescheduled` | M3 (T3.4) | `{ round_id, round_number, candidate: CandidateRef, old_slot: SlotRef, new_slot: SlotRef, reason?: string }` | Candidate gets `ROUND_RESCHEDULED_CANDIDATE`. If the interviewer is unchanged, they get `ROUND_RESCHEDULED_INTERVIEWER`. If it changed, the old interviewer gets `ROUND_CANCELLED_INTERVIEWER` and the new one gets `ROUND_BOOKED_INTERVIEWER`. |
| `round.cancelled` | M3 (T3.5); also M2 (T2.4) if a booked slot's cancellation cascades | `{ round_id, round_number, candidate: CandidateRef, slot: SlotRef, reason?: string }` | `ROUND_CANCELLED_CANDIDATE` and `ROUND_CANCELLED_INTERVIEWER`. If `reason = AUTO_AFTER_FAIL` (sent by M4 after a FAIL), **only** the interviewer is emailed |
| `gate.rejected` | M5 (T5.4) | `{ verification_id, candidate: CandidateRef, guard_user_id, guard_name, reason: string, rejected_at, next_round?: { round_id, round_number, start_at, interviewer_name } }` | `GATE_REJECTED_HR` to each HR recipient. **No photos in the email.** |
| `candidate.interview_completed` | M0 `recomputeCandidateState` (called by M3/M4) | `{ candidate_id, completed_at, completion_reason: "LAST_ROUND_DONE" \| "REJECTED_MIDWAY", last_round_id }` | None required: the overstay job reads DB state. The event is logged and is a hook for future features. |
| `visit.checked_out` | M5 (T5.7) | `{ campus_visit_id, candidate_id, checked_out_at, guard_user_id }` | Resolves any open OVERSTAY alert for the visit (`resolved_reason = CHECKED_OUT`) |

Data is snapshotted in the payload so emails render even if records change later. The dispatcher re-reads **`InterviewRound.status`** before sending booking or reschedule emails (§9.4).

## 5. Email templates

### 5.1 Email service contract (provider-agnostic)
```
EmailSender.send(message) -> { provider_message_id }   // throws TransientError | PermanentError
message = { idempotency_key, from {address,name}, reply_to?, to [address],
            subject, text_body, html_body, attachments [{filename, content_type, bytes}] }
```
- Adapters: one real provider (O2), plus a `LogEmailSender` (dev, writes to the console or a file) and a `FakeEmailSender` (tests, stores messages in memory).
- The adapter maps provider errors to error types. Timeouts, 429 and 5xx are **transient**. Invalid addresses, hard bounces and 4xx validation errors are **permanent**.
- Every template has a plain-text and an HTML version. Variables are HTML-escaped. Times are rendered in `app_timezone` with the zone label, e.g. `Tue 15 Dec 2026, 10:30–11:15 IST`.
- Emails contain **no photos, no ID documents, and no ID numbers**. Links go to `app_base_url`, which requires login.

### 5.2 Templates
Common variables: `candidate_name`, `position`, `round_number`, `interviewer_name`, `date`, `start_time`, `end_time`, `timezone`, `campus_name`, `app_link`, `sender_name`.

| Key | To | Subject | Body variables and notes |
|---|---|---|---|
| `ROUND_BOOKED_CANDIDATE` | candidate | `Interview scheduled: {position}, Round {round_number} on {date}` | date, time range, interviewer_name, campus_name, gate instructions ("bring the ID document you submitted"), contact reply-to. Optional .ics |
| `ROUND_BOOKED_INTERVIEWER` | interviewer | `New interview: {candidate_name}, Round {round_number}, {date} {start_time}` | candidate_name, position, time range, `app_link` to the round. Optional .ics |
| `ROUND_RESCHEDULED_CANDIDATE` | candidate | `Interview rescheduled: {position}, Round {round_number}` | `old_date/old_start_time/old_end_time` → `new_date/new_start_time/new_end_time`, new interviewer_name, reason? Optional .ics (same UID, SEQUENCE+1) |
| `ROUND_RESCHEDULED_INTERVIEWER` | interviewer | `Interview moved: {candidate_name}, Round {round_number}` | old → new times, `app_link` |
| `ROUND_CANCELLED_CANDIDATE` | candidate | `Interview cancelled: {position}, Round {round_number} on {date}` | original time, reason?, contact line. Optional .ics `METHOD:CANCEL` |
| `ROUND_CANCELLED_INTERVIEWER` | interviewer | `Interview cancelled: {candidate_name}, Round {round_number}, {date}` | original time, reason?. Optional .ics cancel |
| `GATE_REJECTED_HR` | HR recipients | `Gate rejection: {candidate_name} ({position}) at {rejected_time}` | candidate_name, position, guard_name, reason, rejected_time, next_round (if any), `app_link` to the verification record (photos are viewable only in the app) |
| `OVERSTAY_SECURITY` | security (only if `overstay_email_enabled`) | `Still on campus: {candidate_name}, {minutes_since_completion} min after interview` | candidate_name, checked_in_time, completed_time, minutes_since_completion, `app_link` to the "Interview done, still on campus" list |

### 5.3 .ics attachment (only if O4 = yes and `attach_ics = true`)
- `UID = round-{round_id}@{app_domain}`. This is stable across reschedules, so calendars update the existing event.
- `SEQUENCE = InterviewRound.calendar_sequence`, incremented on each reschedule or cancel.
- Booked and rescheduled emails use `METHOD:REQUEST`. Cancelled emails use `METHOD:CANCEL` with `STATUS:CANCELLED`.
- DTSTART and DTEND are in UTC. Fields: SUMMARY `Interview – {position} (Round n)`, LOCATION `{campus_name}`, ORGANIZER = sender address, ATTENDEE = the recipient only (no other attendees' emails).

## 6. In-app alerts

**Delivery decision: short polling.** It is stack-agnostic, works through proxies on tablet and phone browsers, and needs no extra infrastructure.
- `GET /api/alerts?status=open&since={cursor}`: returns unacknowledged and unresolved alerts for the caller's role (SECURITY). Polled every **15 s** while a security desk screen is open, and right away on tab focus.
- `POST /api/alerts/{id}/ack`: sets `acknowledged_at/by` (idempotent; a repeat ack returns 200). This is audited.
- The UI (M5) shows a persistent banner with a count badge. A new alert triggers a sound or vibration where the browser allows it. The alert stays visible until it is acknowledged **or** resolved by check-out.
- Worst-case latency: up to 60 s for the job tick plus 15 s for the poll, about 75 s after the 15-minute mark. That is acceptable for "about every minute".
- Upgrade path: the same `InAppAlert` rows can later be pushed over SSE or WebSocket with no schema change.
- The overstay **flag** on the M5 list is derived from `CampusVisit.overstay_alert_sent_at IS NOT NULL`. Acknowledging an alert does not clear the flag; only check-out removes the row from the list.

## 7. Overstay checker job

- **Schedule:** every `overstay_check_interval_seconds` (60). Single runner via `JobLock` (lease = 2 × interval).
- **Rule (from the plan):** interview complete AND checked in AND not checked out AND at least `overstay_threshold_minutes` since completion → alert security, once per visit.

```
now       := clock.now()
threshold := settings.overstay_threshold_minutes

candidates :=
  SELECT v.id AS visit_id, v.candidate_id, v.check_in_at, c.interview_completed_at
  FROM CampusVisit v JOIN Candidate c ON c.id = v.candidate_id
  WHERE v.check_in_at IS NOT NULL
    AND v.check_out_at IS NULL
    AND v.overstay_alert_sent_at IS NULL
    AND c.interview_completed_at IS NOT NULL
    AND GREATEST(c.interview_completed_at, v.check_in_at) + threshold minutes <= now
  ORDER BY c.interview_completed_at
  LIMIT 500

for each row:                                   -- one transaction per visit
  BEGIN
    n := UPDATE CampusVisit SET overstay_alert_sent_at = now
         WHERE id = row.visit_id AND overstay_alert_sent_at IS NULL AND check_out_at IS NULL
    if n = 0: ROLLBACK; continue                -- someone else alerted, or checked out
    INSERT InAppAlert(type=OVERSTAY, dedupe_key='OVERSTAY:'+visit_id, ...)  ON CONFLICT DO NOTHING
    if settings.overstay_email_enabled:
      INSERT Notification(OVERSTAY_SECURITY, one per recipient, dedupe_key='overstay:'+visit_id+':'+addr) ON CONFLICT DO NOTHING
    audit.record(SYSTEM, OVERSTAY_ALERT_RAISED, CampusVisit visit_id, {minutes_since_completion})
  COMMIT
record JobRun(counts: {scanned, alerted})
```

- **Exactly once per visit.** The conditional UPDATE on `overstay_alert_sent_at IS NULL` is the guard, and the unique `dedupe_key` is a second guard.
- **Anchor = max(completed_at, check_in_at)**, so a candidate who checks in after their interview is already complete (an edge case) still gets the full grace period.
- **State-based, not event-based.** Missed ticks (downtime) self-heal: the next run catches every visit that is due. A visit that is long overdue gets one alert, not several.
- Raising the threshold does not un-alert visits that were already alerted.

## 8. Retention purge job

- **Schedule:** daily at `purge_run_time_local` in `app_timezone`. On startup it also runs a **catch-up** if the last `SUCCESS` JobRun is more than 24 h old. Single runner via `JobLock`.
- **Retention anchor per candidate:**
  `last_activity_at = MAX(all InterviewRound slot.end_at for the candidate (any status), all Verification.timestamp for the candidate)`.
  A candidate is eligible when **no round is SCHEDULED** and `last_activity_at + retention_days <= now`.
- **Files in scope:** `Candidate` registered photo and ID document file, plus `Verification` live photo and gate ID photo, for every verification of that candidate.

```
now  := clock.now();  days := settings.retention_days
eligible :=
  SELECT c.id FROM Candidate c
  WHERE (c.files_purged_at IS NULL
         OR EXISTS (SELECT 1 FROM Verification v WHERE v.candidate_id = c.id AND v.files_purged_at IS NULL))
    AND NOT EXISTS (SELECT 1 FROM InterviewRound r WHERE r.candidate_id = c.id AND r.status = 'SCHEDULED')
    AND last_activity_at(c) IS NOT NULL
    AND last_activity_at(c) + days days <= now
  LIMIT 200 per batch (loop until empty or the time budget is used up)

for each candidate:
  for each file_ref in [c.photo_ref, c.id_doc_ref] + [v.live_photo_ref, v.id_photo_ref for v in Verifications where files_purged_at IS NULL]:
     storage.delete(file_ref)               -- idempotent: "not found" = success
  on all deletes OK, in one transaction:
     clear the file_ref columns; set c.files_purged_at = now (if null); set v.files_purged_at = now for each v handled
     audit.record(SYSTEM, FILES_PURGED, Candidate c.id, {files_deleted: n, verification_ids})
  on any delete error: leave the markers unset for the failed items, audit PURGE_FILE_FAILED, continue with the next candidate
record JobRun(status SUCCESS | PARTIAL, counts {eligible, purged_candidates, files_deleted, failures})
```

- **Kept:** every DB row (Candidate, Verification text fields such as decision, reason and timestamp, CampusVisit, InterviewRound, AuditLog, Notification). Only the binary files and their references are removed.
- **Delete before marking** means a crash causes a re-delete (a no-op), never a file that is marked purged but still stored.
- After a purge, M3 must ask for a new photo and ID before booking a new round for that candidate. Signed links for purged files return 410 or "deleted" (M0).
- Candidates with **no rounds and no verifications** are never auto-purged (see Open questions).

## 9. Reliability

### 9.1 Workers and scheduling
| Worker | Cadence | Lock | Batch |
|---|---|---|---|
| Event dispatcher (DomainEvent → Notification / InAppAlert) | every 5 s | `JobLock:dispatcher` | 100 |
| Email sender (Notification → provider) | every 5 s | per-row `locked_until` (several senders are safe) | 50 |
| Overstay checker | 60 s | `JobLock:overstay` | 500 |
| Retention purge | daily plus catch-up | `JobLock:purge` | 200 per loop |

Any scheduler works (cron, a DB-polling loop, a queue library). The contract is: each job exposes `runOnce(now)`, which is pure apart from DB and port side effects. The scheduler only calls it.

### 9.2 Retries
- **Notifications:** exponential backoff `1, 2, 4, 8, 16, 32, 60, 60 min` (cap 60 min, with ±10 % jitter), up to `notification_max_attempts`, then `DEAD`.
  - A `PermanentError` goes to `DEAD` immediately.
  - A `SENDING` row whose `locked_until` has passed (because the worker crashed) is picked up again.
- **Events:** if dispatch fails (e.g. a template rendering bug), the event goes to `FAILED` with backoff. After 8 attempts it stays `FAILED` and an `EVENT_DISPATCH_FAILED` audit entry is written. It is never silently dropped.
- **Jobs:** a failed run is recorded in `JobRun(FAILED)`. The next scheduled tick is the retry, which is safe because both jobs are state-based.

### 9.3 Idempotency
| Layer | Mechanism |
|---|---|
| Event consumption | `ProcessedEvent(consumer, event_id)` is inserted in the same transaction as the Notification and alert rows it creates |
| Notification creation | UNIQUE `dedupe_key` |
| Sending | Provider idempotency key = `Notification.id` where supported. Otherwise delivery is at-least-once: a crash between the provider accepting the message and the row being marked `SENT` can rarely cause a duplicate, which is accepted |
| Overstay | Conditional UPDATE on `overstay_alert_sent_at IS NULL`, plus UNIQUE alert `dedupe_key` |
| Purge | `files_purged_at` markers; storage delete is idempotent |

### 9.4 Ordering and staleness
- Notifications for the same `(round_id, recipient_address)` are sent in `occurred_at` order. The sender skips a row while an older row for the same key is `PENDING` or `FAILED`.
- Before sending a `ROUND_BOOKED_*` or `ROUND_RESCHEDULED_*` email, the sender checks the round's current state. If the round has since been cancelled **and** the cancellation email is queued, the stale email is marked `SUPPRESSED`. This avoids a "booked" email arriving after "cancelled".
- A missing or invalid recipient address marks the row `SUPPRESSED` with a reason. Nothing is sent and the event is not retried.

### 9.5 Clock and timezone
- All timestamps are stored in **UTC**. `app_timezone` is used only for rendering and for the daily schedule. The daily run time follows the timezone's DST rules, though India has no DST.
- Every job and the sender get time from an injectable **`Clock`** (`now()`). No code calls the system time directly.
- Comparisons use DB-side parameters (`:now`), not the DB's `NOW()`, so a fake clock fully controls the behaviour.

### 9.6 Testability
- `FakeClock` (set or advance), `FakeEmailSender` (records messages and can be scripted to throw transient or permanent errors), and `InMemoryStorage` (records deletes).
- Every job is callable as `runOnce(now)` in tests. A dev-only admin endpoint `POST /api/admin/jobs/{name}/run` (ADMIN, disabled in production unless enabled) triggers a run for the end-to-end checks V1 and V3.

## 10. Audit events emitted

The actor is `SYSTEM` unless stated otherwise. All go through the M0 audit service.

| Action | Entity | Details |
|---|---|---|
| `NOTIFICATION_SENT` | Notification | template_key, recipient (masked), event_id |
| `NOTIFICATION_DEAD` | Notification | template_key, last_error, attempts |
| `NOTIFICATION_SUPPRESSED` | Notification | reason |
| `EVENT_DISPATCH_FAILED` | DomainEvent | type, last_error |
| `OVERSTAY_ALERT_RAISED` | CampusVisit | candidate_id, minutes_since_completion, threshold |
| `ALERT_ACKNOWLEDGED` (actor = the user) | InAppAlert | campus_visit_id |
| `ALERT_RESOLVED` | InAppAlert | reason = CHECKED_OUT |
| `FILES_PURGED` | Candidate | files_deleted, verification_ids, retention_days |
| `PURGE_FILE_FAILED` | Candidate | file kind, error |
| `JOB_RUN_FAILED` | JobRun | job_name, error |

## 11. Acceptance criteria

All criteria use `FakeClock` and `FakeEmailSender` unless noted.

**Email**
1. Booking round 1 for a candidate produces exactly 2 SENT emails: `ROUND_BOOKED_CANDIDATE` to the candidate address and `ROUND_BOOKED_INTERVIEWER` to the interviewer, with the correct local time and zone label.
2. Rescheduling to a slot with a **different** interviewer produces 3 emails: candidate rescheduled, old interviewer cancelled, new interviewer booked. Rescheduling with the same interviewer produces 2.
3. Cancelling produces 2 cancellation emails.
4. The same `event_id` dispatched twice produces no duplicate Notification rows.
5. If the state-change transaction rolls back, no event and no email are produced.
6. A gate rejection emails every active HR user, or `hr_rejection_recipients` if set, with the reason and guard name. The email body and attachments contain no image or ID file.
7. With the sender scripted to fail transiently 3 times, the email is SENT on attempt 4, with attempts at +1, +2 and +4 min (± jitter). A permanent error leads to `DEAD` after 1 attempt, plus a `NOTIFICATION_DEAD` audit row.
8. Booked then cancelled, with the booked email still pending: the booked email is `SUPPRESSED` and the cancelled email is SENT.
9. With `attach_ics = true`, the booked, rescheduled and cancelled emails carry an .ics with the same UID, SEQUENCE 0 → 1 → 2, and METHOD REQUEST, REQUEST, CANCEL.

**Overstay**

10. Candidate checked in, last round completed at T. Running the job at T+14:59 raises no alert. At T+15:00 it raises exactly 1 InAppAlert, sets `overstay_alert_sent_at`, and writes 1 audit row.
11. Running the job again at T+16, T+30 and T+120 adds no further alerts for that visit.
12. If the candidate checks out at T+10, no alert is ever raised. If they check out after the alert, the alert is `resolved_at` set and drops out of `GET /api/alerts?status=open`.
13. With `overstay_threshold_minutes = 5`, the alert fires at T+5 on the next run, with no restart.
14. Two job instances running at the same moment raise one alert in total.
15. A candidate rejected mid-way (FAIL in round 1 of 2) who is still checked in raises an alert at completed_at + 15.
16. With `overstay_email_enabled = false`, no email is sent. With it set to true, one `OVERSTAY_SECURITY` email goes to each security recipient.
17. SECURITY can list and ack alerts. HR and INTERVIEWER get 403 on the alert endpoints.

**Retention**

18. Candidate with 2 rounds, the last ending at D, plus one APPROVED and one REJECTED verification. **Advancing the clock to D + 14 days 23 h** and running the purge deletes nothing. **Advancing to D + 15 days** and running it deletes all 6 files (2 registered, 4 gate), sets `files_purged_at` on the Candidate and both Verifications, keeps every row and every AuditLog entry, and writes `FILES_PURGED`.
19. A second purge run deletes 0 files and writes no new audit rows.
20. A candidate with a future SCHEDULED round is not purged, even when an older round is more than 15 days old.
21. If storage delete fails for one file, the other candidates are still purged, the failed candidate stays unmarked, and the job is `PARTIAL`. The next run succeeds and marks it.
22. With `retention_days = 30`, nothing is purged at D+15 and everything is purged at D+30.
23. After a purge, a signed link for a purged file returns "deleted" and the verification text (decision, reason, time) still shows.

**Jobs**

24. After 3 h of downtime the overstay job alerts all overdue visits once on its first run. On startup the purge job catches up if the last success was more than 24 h ago.

## 12. Task mapping

| Task | Spec sections | Notes |
|---|---|---|
| T6.1 Email provider and sender (O2) | §5.1, §3.5 | Only the adapter is blocked; all the rest builds against `LogEmailSender` and `FakeEmailSender` |
| T6.2 Email service plus booking, reschedule and cancel templates | §3.1–3.2, §4, §5.1–5.2, §9.2–9.4 | Includes the outbox and dispatcher |
| T6.3 .ics decision (O4) | §5.3 | Behind `attach_ics`; `calendar_sequence` column only if adopted |
| T6.4 Gate rejection email to HR | §4 `gate.rejected`, §5.2 | |
| T6.5 Overstay checker | §7, AC 10–16 | |
| T6.6 In-app alerts plus channel decision (O3) | §3.3, §6, `overstay_email_enabled` | SMS deferred |
| T6.7 Retention purge | §8, AC 18–23 | |
| T6.8 Scheduling, retries, idempotency | §3.4, §9, AC 7, 14, 24 | |

## 13. Assumptions

1. M0 provides a transactional `events.publish()` that writes to `DomainEvent` (the outbox). The producers M2, M3, M4 and M5 call it inside their own transaction.
2. M4 persists `Candidate.interview_completed_at` (T4.5). The overstay rule uses it, not the round's slot end time.
3. "Last round" for retention means the latest slot end time over **all** the candidate's rounds, including cancelled and no-show rounds, and the latest gate verification. A candidate with any SCHEDULED round is never purged.
4. The retention purge also deletes **gate-captured** images (from Verification), not only HR's uploads, since the plan says "photos and ID documents" without qualification.
5. Gate rejection emails go to all active HR users by default. There is no "owning recruiter" field in the data model.
6. Overstay alerts are not repeated or escalated after the first one ("each visit is alerted only once"). Acknowledging the alert does not clear the overstay flag.
7. Overstay email is off by default (in-app only) until O3 is decided.
8. A SYSTEM actor is valid in AuditLog.
9. The campus timezone defaults to Asia/Kolkata (inferred from DPDP), and is configurable.
10. Emails never include photos, ID files or ID numbers. HR views evidence in the app through short-lived links.
11. Polling at 15 s is enough for alert latency.
12. Settings changes apply on the next job tick, not retroactively to alerts already sent.

## 14. Open questions

1. **O2:** Which email provider, and which sender address and display name? Is there a reply-to (e.g. an HR mailbox)?
2. **O4:** Attach an .ics invite to the candidate emails, the interviewer emails, both, or neither?
3. **O3:** Overstay channel: in-app only, or email (to a shared security mailbox or to individual guards) or SMS as well?
4. Should gate rejection emails go to all HR, a configured list, or only the HR user who booked the candidate (which would need a `booked_by` field)?
5. Retention for candidates who never had a round or were never verified (e.g. created and then abandoned): purge N days after creation, or never automatically?
6. If a purged candidate is invited back, is re-uploading the photo and ID acceptable, or should the retention clock pause while HR marks a candidate "on hold"?
7. Should overstay alerts escalate (e.g. a reminder every 15 min, or to Admin) if no one acknowledges them?
8. Should emails to interviewers include candidate contact details (phone, email), or only the name and position (privacy)?
