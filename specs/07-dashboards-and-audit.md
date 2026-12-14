# M7 — Dashboards and audit log viewer

Status: draft · Delivery phase: 5 · Tasks: T7.1–T7.4
Source plan: `now-there-is-a-cheerful-wand.md` · Shared model and audit catalogue: [00-foundation.md](00-foundation.md) (M0)

---

## 1. Purpose & scope

M7 gives HR and Admin a read-only overview of the system, gives Admin a searchable audit trail, and adds a shared UI shell that every module's screens sit in.

**In scope**
- **HR dashboard** (T7.1): today's schedule, candidate counts by derived state, and recent gate rejections.
- **Admin dashboard** (T7.2): user counts and a recent-users summary, a read-only settings summary, and high-level operational counts.
- **Audit log viewer** (T7.3): filters (actor, action, entity, date range), pagination, a detail drawer and CSV export.
- **UI shell and polish** (T7.4): shared layout, navigation for each role, landing page for each role, and standard empty, loading and error states that all modules use.

**Out of scope**
- Writing or changing domain data. M7 is **read-only** over every other module's data. Its only write is the audit entry it records when someone exports the log.
- User CRUD and the settings form, which belong to M1 (T1.3, T1.4). The Admin dashboard links to them.
- The security desk lists, which belong to M5 (T5.5, T5.6). The Admin dashboard shows their counts only.
- Defining entities, the derived-state rules or the audit action catalogue, which belong to M0.
- Charts and trends over time. v1 shows counts and tables only (see Assumptions).

---

## 2. Dependencies

| Dependency | Owner | What M7 needs from it |
|---|---|---|
| Data model: User, Candidate, Slot, InterviewRound, Verification, CampusVisit, AuditLog, Settings | M0 (T0.3) | Read access. M7 adds **indexes only** (section 9) and no columns. |
| Derived candidate state function | M0 (T0.4) | A single shared function or view that returns `SCHEDULED / CHECKED_IN / INTERVIEW_COMPLETE / CHECKED_OUT / REJECTED_AT_GATE` for a candidate, and that can be applied to a set of candidates (for the counts). M7 must not re-implement the rules. |
| Completion timestamp | M4 (T4.5) | When a candidate became INTERVIEW_COMPLETE, used for "time since completion". |
| Audit service and action catalogue | M0 (T0.7) | The list of action codes (for the action filter) and entity types. M7 needs **one new action**: `AUDIT_LOG_EXPORTED`. Each entry needs a stable `id` for pagination. |
| Private file storage and signed links | M0 (T0.5) | Short-lived links for gate-rejection photos. A way to tell that a file has been purged (for example, the file reference is null or `files_purged_at` is set). |
| Auth, session, RBAC | M1 (T1.1, T1.2) | The current user and role. Route and API guards. |
| Users and settings screens | M1 (T1.3, T1.4) | Deep-link targets from the Admin dashboard. |
| Candidate detail, slots, interviewer and security screens | M2–M5 | Deep-link targets and navigation entries in the shell. |
| Overstay alerts and retention purge | M6 (T6.5, T6.7) | Fields such as `CampusVisit.overstay_alert_sent_at`, and the audit entries the purge job writes (used for "last purge run"). |

---

## 3. API endpoints

General conventions:
- All endpoints are `GET` except export, which is also `GET` but streams a file.
- Timestamps are ISO-8601 UTC in requests and responses. The UI shows them in the campus timezone (one campus, so one timezone, set in Settings).
- "Today" means 00:00–23:59:59 in the campus timezone. `date=YYYY-MM-DD` overrides it.
- Errors use this body: `{ "error": { "code": "...", "message": "...", "details": {...} } }`.

| Code | HTTP | When |
|---|---|---|
| `UNAUTHENTICATED` | 401 | No session, or the session has expired |
| `FORBIDDEN` | 403 | The role is not allowed (section 8) |
| `VALIDATION_ERROR` | 400 | Bad parameter: unknown action or entity type, invalid date, `from > to`, range too long, `limit` out of range, malformed cursor |
| `EXPORT_TOO_LARGE` | 422 | More than 50,000 rows match the export (`details.count` gives the number) |
| `INTERNAL` | 500 | Unexpected error. The UI shows the error state with a retry button. |

### 3.1 HR dashboard

**`GET /api/dashboard/hr/today?date=YYYY-MM-DD&include_cancelled=false`**

Returns today's rounds, ordered by `slot.start_time` and then `round_number`.
```json
{
  "date": "2026-12-13",
  "generated_at": "2026-12-13T05:30:00Z",
  "rounds": [{
    "round_id": "…", "round_number": 2, "round_status": "SCHEDULED",
    "result": null,
    "start_time": "…", "end_time": "…",
    "candidate": { "id": "…", "name": "…", "position": "…", "derived_state": "CHECKED_IN" },
    "interviewer": { "id": "…", "name": "…", "active": true }
  }],
  "summary": { "total": 12, "scheduled": 7, "completed": 4, "no_show": 1, "cancelled": 0 }
}
```

**`GET /api/dashboard/hr/candidate-states?date=YYYY-MM-DD`**

Returns candidate counts for **today's cohort** (definition in section 4.2).
```json
{ "date": "…", "counts": { "SCHEDULED": 3, "CHECKED_IN": 2, "INTERVIEW_COMPLETE": 1, "CHECKED_OUT": 4, "REJECTED_AT_GATE": 1 }, "total": 11 }
```

**`GET /api/dashboard/hr/candidates?date=YYYY-MM-DD&state=CHECKED_IN`**

Returns the candidates behind one count tile: `[{ id, name, position, derived_state, next_round_start, checked_in_at, completed_at }]`. A `state` outside the five values returns `VALIDATION_ERROR`.

**`GET /api/dashboard/hr/gate-rejections?from=…&to=…&limit=20&cursor=…`**

The default range is the last 7 days, ending now. Results are newest first.
```json
{
  "items": [{
    "verification_id": "…", "timestamp": "…",
    "candidate": { "id": "…", "name": "…", "position": "…" },
    "guard": { "id": "…", "name": "…" },
    "reason": "Photo does not match ID",
    "files_available": false,
    "files_purged_at": "2026-12-01T00:30:00Z"
  }],
  "next_cursor": null
}
```

**`GET /api/dashboard/hr/gate-rejections/{verification_id}/files`**

Returns short-lived signed links to the live photo and gate ID photo, plus HR's registered photo and ID for side-by-side review: `{ live_photo_url, gate_id_url, registered_photo_url, registered_id_url, expires_at }`. Any link whose file is gone is `null`. If all four files are gone, the response is `410 FILES_PURGED` with `details.purged_at`. Each call is recorded in the audit log as a file access, using the M0 action for viewing a file (if M0 defines one).

### 3.2 Admin dashboard

**`GET /api/dashboard/admin/summary`**
```json
{
  "users": {
    "by_role": { "ADMIN": {"active": 1, "inactive": 0}, "HR": {"active": 3, "inactive": 1}, "INTERVIEWER": {…}, "SECURITY": {…} },
    "total_active": 18, "total_inactive": 2,
    "recent": [{ "id": "…", "name": "…", "role": "HR", "active": true, "created_at": "…" }]
  },
  "settings": { "overstay_threshold_minutes": 15, "retention_days": 15, "email_sender": "…", "timezone": "Asia/Kolkata", "updated_at": "…", "updated_by": {"id": "…", "name": "…"} },
  "ops": {
    "rounds_today": 12, "candidates_today": 11,
    "on_campus_now": 3, "done_still_on_campus": 1, "overstay_alerted_open": 1,
    "gate_rejections_today": 1, "gate_rejections_7d": 2,
    "last_purge_run_at": "…", "last_purge_files_deleted": 14
  },
  "generated_at": "…"
}
```
`recent` lists the 5 most recently created users. Each `ops` metric is defined in section 5.2. If the settings record is missing, `settings` is `null` and the UI shows a "Settings not configured" warning.

### 3.3 Audit log

**`GET /api/audit-logs`**

| Param | Type | Default | Notes |
|---|---|---|---|
| `actor_id` | user id, or `SYSTEM` | none | `SYSTEM` matches entries written by background jobs (null actor) |
| `action` | repeatable action code | none | Each code must be in the M0 catalogue |
| `entity_type` | enum from M0 | none | For example, `CANDIDATE`, `INTERVIEW_ROUND`, `SLOT`, `VERIFICATION`, `CAMPUS_VISIT`, `USER`, `SETTINGS` |
| `entity_id` | string | none | Requires `entity_type` |
| `from`, `to` | ISO datetime | last 7 days | Inclusive `from`, exclusive `to`. The range can be at most 366 days. |
| `limit` | 1–100 | 50 | |
| `cursor` | opaque | none | Keyset on `(timestamp DESC, id DESC)` |

Response:
```json
{
  "items": [{
    "id": "…", "timestamp": "…",
    "actor": { "id": "…", "name": "…", "role": "SECURITY" },
    "action": "VERIFICATION_REJECTED",
    "entity": { "type": "VERIFICATION", "id": "…", "label": "Ravi K. — gate verification" },
    "details": { "reason": "…" }
  }],
  "next_cursor": "…", "prev_cursor": "…"
}
```
- `actor` is `null` for system entries, and the UI shows "System".
- `entity.label` is filled in on a best-effort basis from the current entity. If the entity no longer exists, or its PII has been purged, `label` is `null` and the UI shows `type #id`.
- `details` is whatever M0 stores. M7 shows it as key/value pairs and never shows file URLs or file keys.

**`GET /api/audit-logs/{id}`**

Returns one entry in the same shape, or `404 NOT_FOUND`.

**`GET /api/audit-logs/filters`**

Returns `{ actions: [{code, label}], entity_types: [...], actors: [{id, name, role, active}] }`, used to fill the filter dropdowns. Actors include inactive users, because their history still matters.

**`GET /api/audit-logs/export.csv`** (same filters, no `cursor` or `limit`)
- Streams `text/csv; charset=utf-8` with a UTF-8 BOM, named `audit-log_<from>_<to>.csv`.
- Columns: `id, timestamp_utc, timestamp_local, actor_id, actor_name, actor_role, action, entity_type, entity_id, details_json`.
- If more than 50,000 rows match, it returns `422 EXPORT_TOO_LARGE`.
- Cells that start with `= + - @` (tab or CR also) get a `'` prefix to prevent formula injection.
- A successful export writes one `AUDIT_LOG_EXPORTED` entry: actor, entity type `AUDIT_LOG`, and `details` holding the filters and row count.

---

## 4. HR dashboard (T7.1)

Route `/hr` (the HR landing page). It refreshes automatically every 60 s while the tab is visible, and has a manual "Refresh" button that shows "Updated hh:mm".

### 4.1 Layout
```
┌ Shell header ─────────────────────────────────────────────────────────┐
│ HR Dashboard            [◀ date ▶] [Today]              Updated 11:02 ⟳ │
├───────────────────────────────────────────────────────────────────────┤
│ [Scheduled 3] [Checked in 2] [Interview complete 1] [Checked out 4]     │
│ [Rejected at gate 1]          ← state tiles, click = filtered list       │
├──────────────────────────────────────────┬────────────────────────────┤
│ Today's schedule      [☐ show cancelled] │ Gate rejections (7 days)   │
│ Time  | Candidate | Round | Interviewer  │ Time | Candidate | Guard   │
│       | State     | Round status/result  │ Reason (truncated) | Files │
│ …                                        │ …              [View all →]│
└──────────────────────────────────────────┴────────────────────────────┘
```
On screens narrower than 1024 px, the two columns stack, with the schedule first.

### 4.2 Widgets and metric definitions

| Widget | Exact definition |
|---|---|
| **Today's schedule** | Every InterviewRound whose Slot `start_time` falls in today (campus timezone). Rounds with status `CANCELLED` are hidden unless "show cancelled" is ticked. Columns: start–end time, candidate name (links to the M3 candidate detail), position, round number, interviewer name (marked "inactive" if the user is deactivated), round status, result (if COMPLETED), and the candidate's derived state as a badge. Rows are sorted by start time. |
| **Schedule summary** (above the table) | `total` = rounds shown, excluding cancelled ones. `scheduled`, `completed`, `no_show` = rounds today with that status. `cancelled` = rounds today with status CANCELLED, always counted even when hidden. |
| **Today's cohort** (basis for the state tiles) | Distinct candidates who have at least one non-cancelled InterviewRound whose slot starts today, **plus** candidates with a Verification or CampusVisit event (check-in, check-out, rejection) timestamped today. This keeps a candidate who was rejected at the gate in the count even if HR later cancelled their rounds. |
| **State tiles** | For each derived state, the number of cohort candidates whose current derived state (from M0) equals that state. The five tiles add up to the cohort size. Clicking a tile opens a list of those candidates. |
| **Gate rejections** | Verifications with `decision = REJECTED` and a timestamp in the range (default: the last 7 days, newest first, 10 rows). Columns: time, candidate, guard, reason (truncated at 80 characters, full text on hover or tap), and files. Clicking "View" opens a side-by-side modal (live photo and gate ID next to the registered photo and ID). "View all" opens the full list (paginated, with a date range). A rejection timestamped today also has a "Today" badge. |

### 4.3 Missing files after retention purge
- If `files_available = false`, the Files cell shows "Deleted per retention policy" with the purge date. There is no View button, but the reason, guard and timestamp still show.
- If some files remain (for example, the live photo is purged but the registered photo is not), the modal shows a placeholder for each missing image: a grey box labelled "File deleted (retention)". It must never show a broken-image icon.
- If a signed link expires while the modal is open, the image fails to load and the client requests new links once. If that also fails, it shows the placeholder.

---

## 5. Admin dashboard (T7.2)

Route `/admin` (the Admin landing page). It refreshes automatically every 60 s.

### 5.1 Layout
```
┌ Admin Dashboard ─────────────────────────────────────── Updated 11:02 ⟳ ┐
│ Ops today: [Rounds 12] [Candidates 11] [On campus 3] [Done, still here 1]│
│            [Overstay alerted 1] [Gate rejections 1 today / 2 in 7d]      │
├────────────────────────────────┬────────────────────────────────────────┤
│ Users                          │ Settings                     [Edit →]  │
│ Role       Active  Inactive    │ Overstay threshold   15 min            │
│ Admin      1       0           │ Retention            15 days           │
│ HR         3       1           │ Email sender         noreply@…         │
│ Interviewer…                   │ Timezone             Asia/Kolkata      │
│ Security   …                   │ Last changed 10 Dec by A. Admin        │
│ Recently added (5)  [Manage →] │                                        │
├────────────────────────────────┴────────────────────────────────────────┤
│ System: Last retention purge 13 Dec 02:00 · 14 files deleted             │
│ Recent audit activity (10)                                [Open log →]   │
└─────────────────────────────────────────────────────────────────────────┘
```

### 5.2 Metric definitions

| Metric | Definition |
|---|---|
| Users by role | `COUNT(User)` grouped by `role` and `active` |
| Recently added | The 5 users with the latest `created_at` |
| Rounds today | InterviewRounds whose slot starts today and whose status is not CANCELLED |
| Candidates today | Size of the "today's cohort" (section 4.2) |
| On campus now | CampusVisits with `check_in_time` set and `check_out_time` null (the same rule as the M5 list) |
| Done, still on campus | Visits that are on campus now whose candidate's derived state is `INTERVIEW_COMPLETE` |
| Overstay alerted (open) | Visits that are on campus now with `overstay_alert_sent_at` set |
| Gate rejections | Verifications with `decision = REJECTED`, counted for today and for the last 7 days |
| Last retention purge | Timestamp and `details.files_deleted` from the most recent purge entry in the audit log (M6). "Never run" if there is none. It turns amber if the last run was more than 26 h ago. |
| Recent audit activity | The latest 10 audit entries, in the viewer's row format |

Every tile deep-links somewhere. The users table links to M1 user management (filtered by role). Settings has an "Edit" link to the M1 settings screen. Tiles link to the audit viewer with filters already applied. Admin has no security-desk screens, so on-campus tiles show counts only.

---

## 6. Audit log viewer (T7.3)

Route `/admin/audit`.

### 6.1 Layout
```
┌ Audit log ──────────────────────────────────────────────────────────────┐
│ Actor [any ▾]  Action [multi ▾]  Entity [type ▾][id____]                 │
│ From [2026-12-06 00:00]  To [2026-12-13 23:59]  [Last 24h|7d|30d]        │
│ [Apply] [Reset]                                        [Export CSV ⤓]    │
├─────────────────────────────────────────────────────────────────────────┤
│ Time (local)        │ Actor (role)       │ Action              │ Entity  │
│ 13 Dec 10:41:07     │ R. Guard (SECURITY)│ Verification reject │ VERIF…  │
│ …                                                                        │
├─────────────────────────────────────────────────────────────────────────┤
│                          [◀ Newer]  [Older ▶]          50 per page ▾     │
└─────────────────────────────────────────────────────────────────────────┘
```

### 6.2 Behaviour
- The filters are stored in the URL query string, so a filtered view can be bookmarked or shared and the browser's Back button works. The default view is the last 7 days with no other filters.
- Pagination uses a keyset cursor, with Newer and Older buttons. No total count is shown, to keep it fast. The toolbar shows "Showing N entries".
- Clicking a row opens a detail drawer with the full timestamp in both UTC and local time, the actor (with their email and active flag), the action code and label, the entity type and id, and the details as key/value pairs.
- The entity link goes to the owning module's detail screen when the viewer's role is allowed to see it and the entity still exists. Otherwise it is plain text.
- Clicking an entity id inside the drawer sets the filter to `entity_type + entity_id`, giving the full history of that record.
- Export uses the current filters. If the server returns `EXPORT_TOO_LARGE`, the UI says "N rows match; narrow the date range (max 50,000)."
- Rows written by background jobs show "System" as the actor, so the actor filter has a "System" option.
- Log rows whose candidate files have been purged look the same as other rows. The viewer never links to files.

---

## 7. Shared UI shell & navigation per role (T7.4)

### 7.1 Shell
- **Header**: product name, the current page title, the user's name and role badge, and Logout.
- **Left nav**: collapses into a hamburger menu below 768 px. It shows only the entries for the user's role.
- **Content area**: a page title, optional page actions, and the page body.
- **Session expiry**: any 401 response redirects to login and returns the user to the same URL afterwards.
- **Forbidden pages**: the nav never shows links the role cannot use. If the user types such a URL directly, the app shows a 403 page saying "You don't have access to this page" with a link to their landing page.

### 7.2 Navigation and landing page per role

| Role | Landing | Nav entries (owning module) |
|---|---|---|
| ADMIN | `/admin` | Dashboard (M7) · Users (M1) · Settings (M1) · Audit log (M7) |
| HR | `/hr` | Dashboard (M7) · Candidates (M3) · Schedule / Slots (M2, M3) · Gate rejections (M7, full list) |
| INTERVIEWER | `/interviewer` (M4 "My upcoming rounds") | My rounds (M4) · My availability (M2) |
| SECURITY | `/security` (M5 search) | Today's candidates (M5) · On campus now (M5) · Done, still on campus (M5, with a count badge of open overstays) |

The Security shell must work on a phone or tablet, as M5 requires. Its nav becomes a bottom tab bar below 768 px.

### 7.3 Standard states (a shared component used by every module)

| State | Rule |
|---|---|
| Loading | A skeleton of the widget's shape. A spinner only for actions under 1 s. Never a blank screen. |
| Empty | An icon, one line of explanation and an optional action. Examples: "No interviews scheduled today" with [Book a round] for HR; "No gate rejections in the last 7 days"; "No audit entries match these filters" with [Reset filters]. |
| Error | A message per widget: "Couldn't load X" with [Retry]. On a dashboard, one widget failing does not break the others. |
| Purged file | A grey placeholder with "File deleted (retention)". Never a broken image. |
| Stale data | The "Updated hh:mm" label turns amber if an automatic refresh has failed twice in a row. |

### 7.4 Consistency checklist (the polish pass)
- One date and time format: `13 Dec 2026, 10:41` in local time, with the full UTC time on hover.
- One badge colour per derived state, used everywhere (M3, M5, M7): SCHEDULED grey, CHECKED_IN blue, INTERVIEW_COMPLETE amber, CHECKED_OUT green, REJECTED_AT_GATE red. Each badge also shows its text label, so colour is never the only signal.
- Shared table component: sortable headers where sorting is supported, sticky header, and pagination in the same place on every table.
- Confirmation dialogs for destructive actions (in other modules) all use the same component and the same wording pattern.
- Accessibility: keyboard navigation, visible focus, labels on every form field, text contrast of at least 4.5:1.

---

## 8. Permissions

| Endpoint / screen | ADMIN | HR | INTERVIEWER | SECURITY |
|---|---|---|---|---|
| `/hr` and `/api/dashboard/hr/*` | ✗ | ✓ | ✗ | ✗ |
| `/api/dashboard/hr/gate-rejections/{id}/files` | ✗ | ✓ | ✗ | ✗ |
| `/admin` and `/api/dashboard/admin/summary` | ✓ | ✗ | ✗ | ✗ |
| `/admin/audit` and `/api/audit-logs*` (including export) | ✓ | ✗ | ✗ | ✗ |

- Deactivated users are rejected at login or session check by M1, so they cannot reach any of these.
- The UI hides links, but the server enforces every rule. V4 checks each cell of this matrix.

---

## 9. Performance (query patterns, indexes needed)

Targets: each dashboard endpoint under 500 ms at p95, and each audit page under 300 ms at p95, with 1 M audit rows and 50 k candidates.

| Query | Pattern | Index (M7 asks M0 to add these in its migrations) |
|---|---|---|
| Today's schedule | Slot `start_time` in range → join InterviewRound → Candidate, User | `Slot(start_time)`, `InterviewRound(slot_id)`, `InterviewRound(candidate_id, status)` |
| Cohort and state tiles | Candidate ids from today's rounds, plus Verification and CampusVisit events today, then the derived-state function over that set | `Verification(timestamp)`, `CampusVisit(check_in_time)`, `CampusVisit(check_out_time)` |
| Gate rejections | `decision = REJECTED` ordered by timestamp desc | `Verification(decision, timestamp DESC)` |
| On campus now and overstay counts | `check_out_time IS NULL AND check_in_time IS NOT NULL` | A partial or filtered index on `CampusVisit(check_in_time) WHERE check_out_time IS NULL`, or `(check_out_time, check_in_time)` |
| User counts | `GROUP BY role, active` | `User(role, active)`. The table is small. |
| Audit page (default) | Range on timestamp, keyset `(timestamp, id) < cursor` | `AuditLog(timestamp DESC, id DESC)` |
| Audit by actor, action or entity | Equality filter plus timestamp range | `AuditLog(actor_id, timestamp DESC)`, `AuditLog(action, timestamp DESC)`, `AuditLog(entity_type, entity_id, timestamp DESC)` |
| Last purge run | Latest row for the purge action | Covered by `AuditLog(action, timestamp DESC)` |

Other rules:
- The state tiles compute derived state for the cohort only (tens of candidates), never for the whole table.
- Joins to look up actor names are batched (one query per page, not one per row).
- The export streams results in chunks of 1,000 rows. It does not load everything into memory.
- No caching in v1. If needed later, dashboard responses can be cached for 30 s per role.

---

## 10. Edge cases

| Case | Expected behaviour |
|---|---|
| Files purged by retention (photos or ID gone, rows kept) | The rejection still shows with reason, guard and time. Files show "Deleted per retention policy". The files endpoint returns `410 FILES_PURGED` when all four files are gone. No broken images. |
| Candidate record anonymised or deleted later (if M0 ever does this) | Audit rows still show. `entity.label = null`, so the UI shows `CANDIDATE #id`. No link. |
| Actor deactivated | The audit row shows their name with an "(inactive)" tag. They still appear in the actor filter. |
| Background-job entries | Actor shows as "System". Filter with `actor_id=SYSTEM`. |
| Interviewer deactivated but has rounds today | The row still shows, with an "inactive" tag on the interviewer. |
| Round rescheduled from today to another day | It leaves today's schedule. The candidate leaves today's cohort unless they also had a gate event today. |
| Candidate rejected at gate, then HR cancels the rounds | The candidate is still in today's cohort (gate event today) and counted under REJECTED_AT_GATE. |
| Candidate rejected, then approved on a second attempt the same day | The derived state from M0 wins (CHECKED_IN or later). The earlier rejection still appears in the gate rejections list. |
| Rounds spanning midnight | Assigned to the day of `start_time`. |
| No settings record | The Admin settings card shows a "Settings not configured" warning with a link to M1. Other widgets still work. |
| Audit `from > to`, range over 366 days, unknown action | `400 VALIDATION_ERROR` with the field name. The UI checks these before sending. |
| Cursor from a different filter set, or tampered with | `400 VALIDATION_ERROR`. The UI resets to the first page. |
| New entries arrive while paging | Keyset paging means rows already seen don't repeat or move. New rows appear only after "Refresh" or going back to the first page. |
| Export over 50 k rows | `422 EXPORT_TOO_LARGE` with the count, and the UI message asks the user to narrow the filters. |
| `details` holds text that looks like a formula | Escaped in CSV. HTML-escaped in the UI. |
| Signed link expires while the modal is open | Ask for new links once, then show the placeholder. |
| Empty day (no rounds, no events) | All tiles show 0. The schedule shows its empty state. |
| Overstay threshold changed in settings | Dashboards read counts from M5 and M6 data. They don't apply the threshold themselves, except to label "Overstay" using the current setting. |

---

## 11. Acceptance criteria (testable)

**HR dashboard (T7.1)**
1. With seed data (one candidate with 2 rounds today and 1 cancelled round), the schedule shows 2 rows sorted by start time. Ticking "show cancelled" shows 3. The summary shows `total=2, cancelled=1`.
2. After security approves the candidate, a refresh moves 1 from the SCHEDULED tile to CHECKED_IN. After both rounds are completed, the candidate moves to INTERVIEW_COMPLETE. After check-out, they move to CHECKED_OUT. At every point the tiles add up to the cohort size.
3. After a guard rejects a candidate, the rejection appears at the top of the gate rejections list within 60 s (or on Refresh), with the reason and guard name. View opens the side-by-side modal with 4 images.
4. With the clock moved forward 15 days and the purge run (V3), the same rejection still appears, the Files cell shows "Deleted per retention policy", the files endpoint returns 410, and no broken images appear anywhere.
5. Clicking a state tile lists exactly the candidates counted in that tile.

**Admin dashboard (T7.2)**
6. The user counts per role and active flag match the database. Deactivating a user in M1 moves them from active to inactive after a refresh.
7. The settings card shows the current values and the last editor. "Edit" opens the M1 settings screen.
8. "On campus now", "Done, still on campus" and "Overstay alerted" equal the row counts of the matching M5 lists at the same moment.
9. After the purge job runs, "Last retention purge" shows its time and the number of files deleted. With no run in 26 h, it shows amber.

**Audit log viewer (T7.3)**
10. Each filter on its own (actor, System, action, entity type plus id, date range) returns only matching rows. Combined filters work as AND.
11. Paging through 120 matching rows at 50 per page gives 50, 50, 20 rows, with no duplicates or gaps, even when new rows are inserted while paging.
12. Filters survive a page reload (they are in the URL).
13. CSV export of a filtered view has the same rows as the screen across all pages. It opens correctly in a spreadsheet app, including non-ASCII names. Cells starting with `=` are escaped. An `AUDIT_LOG_EXPORTED` entry is written with the filters and row count.
14. An export matching more than 50,000 rows returns 422, and the UI shows the message.
15. The V1 happy path produces, in order, audit entries for the booking, verification approval, check-in, both round completions, the overstay alert (System) and check-out, all visible in the viewer.

**Shell and polish (T7.4)**
16. Each role lands on its own landing page after login, and its nav shows exactly the entries in section 7.2.
17. Each role gets 403 from every M7 API it is not allowed in the section 8 matrix, and the 403 page from the matching URLs.
18. Every M7 widget shows a skeleton while loading, the defined empty state when there is no data, and a per-widget error with Retry when its API fails (tested by forcing 500s). The other widgets keep working.
19. Derived-state badges use the same colour and label on the M3, M5 and M7 screens.
20. The Security shell works at a width of 375 px (bottom tab bar, no horizontal scrolling).

---

## 12. Task mapping

| Task | Covered by |
|---|---|
| T7.1 HR dashboard | §3.1, §4, §10 (purge cases), AC 1–5 |
| T7.2 Admin dashboard | §3.2, §5, AC 6–9 |
| T7.3 Audit log viewer | §3.3, §6, §9 (audit indexes), AC 10–15 |
| T7.4 UI polish and consistency | §7, AC 16–20 |

Suggested subtasks:
- T7.1a: the HR APIs and cohort query
- T7.1b: the HR dashboard UI and the rejection modal with purged-file handling
- T7.2a: the summary API
- T7.2b: the Admin dashboard UI
- T7.3a: the list, detail and filter APIs with keyset paging
- T7.3b: the viewer UI with URL-backed filters
- T7.3c: CSV export, with its audit entry
- T7.4a: the shell and role nav
- T7.4b: the shared state components and badges
- T7.4c: the consistency sweep across M1–M6 screens

---

## 13. Assumptions

1. M0 gives AuditLog a unique `id`, splits entity into `entity_type` and `entity_id`, has an optional `details` (JSON), and allows a null `actor_id` for System entries. The plan lists only "actor, action, entity, timestamp".
2. M0 adds the action `AUDIT_LOG_EXPORTED` and the entity type `AUDIT_LOG` to its catalogue. The M6 purge job writes an audit entry with `details.files_deleted`.
3. Purged files can be detected from the data (a null file reference or `files_purged_at`). M7 never probes storage to find out.
4. The audit log viewer is **Admin-only**. HR sees gate rejections through its own dashboard (see Open question 1).
5. "Today" uses a single campus timezone, held in Settings (one campus). If M1 settings doesn't include a timezone, it falls back to the server's configured timezone.
6. Dashboards refresh by polling every 60 s. No real-time push in v1.
7. No charts or trends in v1. Counts and tables cover the plan's needs.
8. Viewing rejection photos from the HR dashboard counts as a file access and is recorded in the audit log, if M0 has such an action.
9. Admin's dashboard shows on-campus counts but doesn't link to the security desk lists, since Admin has no security screens.
10. CSV export runs synchronously and is capped at 50,000 rows. There is no background export job.
11. The default audit range is the last 7 days, and the maximum range per query is 366 days.

---

## 14. Open questions

1. Should **HR** also have access to the audit log viewer (perhaps limited to candidate, scheduling and verification actions), or keep it Admin-only?
2. Should **Admin** be able to see gate-rejection photos, or only HR? The current spec says HR only.
3. Is CSV export of the audit log wanted at all in v1? It is marked optional in the plan. Is the 50,000-row cap acceptable?
4. How long are **audit log rows** kept: forever, or for a fixed period such as N years? This affects index sizing and whether the viewer needs an archive.
5. Does the Admin dashboard need a "jobs health" panel (overstay checker last run, email failures), or is "last purge run" enough?
6. Should the HR dashboard show interviewer feedback text inline in today's schedule, or only the result, with feedback kept on the candidate detail page (M3)?
