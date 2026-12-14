# M2 — Interviewer Availability (Slots)

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` · Tasks: `tasks.md` → M2 (T2.1–T2.4)

---

## 1. Purpose & scope

Interviewers (for themselves) and HR (for any interviewer) publish **free time slots**. HR later books candidates' rounds into them (M3).

**In scope**
- Create, edit and cancel slots, including creating several at once.
- Per-interviewer overlap validation.
- Ownership rules: interviewers manage their own slots, HR manages anyone's.
- Calendar and list views, filtered by interviewer, date range and status.
- Rules for editing or cancelling a BOOKED slot.
- An internal **slot reservation interface** that M3 uses to book and free slots safely under concurrency.

**Out of scope**
- Booking, rescheduling and cancelling rounds, and candidate data (M3).
- Emails (M6). M2 sends no emails itself; see §6.4.
- Defining the Slot, User or InterviewRound entities (M0).
- Recurring availability patterns (see Open questions).

---

## 2. Dependencies

| Depends on | What M2 needs |
|---|---|
| M0 Foundation | Slot entity (id, interviewer, start, end, status FREE/BOOKED/CANCELLED); the InterviewRound → slot link; audit log service (T0.7); campus timezone setting |
| M1 Auth & roles | Authenticated user and role on every request; RBAC middleware (T1.2); a list of active interviewers (`GET /api/users?role=INTERVIEWER&active=true`, or an equivalent) for the filter and create dropdowns |
| M3 Scheduling | Consumes the reservation interface (§4.3). Provides `cancelRound(roundId, reason, actor)` for the HR cascade-cancel (§6.3) and the "Book candidate" screen that M2 links to |
| M6 Notifications | Indirect only: M3 raises change events when a cascade-cancel cancels a round |

---

## 3. Data additions

These are proposed additions to M0's Slot entity. M0 owns the final schema.

| Field | Type | Purpose |
|---|---|---|
| `version` | integer, starts at 1 | Optimistic concurrency. Incremented on every state or time change |
| `created_by` | User ref | Who created the slot (the interviewer or HR) |
| `created_at`, `updated_at` | timestamp (UTC) | Housekeeping |
| `cancelled_by`, `cancelled_at` | User ref, timestamp | Set when the status becomes CANCELLED |
| `cancel_reason` | text, max 500 characters | Required when cancelling |
| `notes` | text, max 500 characters, optional | Free text, such as a room or "panel with X" |

**Storage rules**
- `start` and `end` are stored in UTC.
- An interval is half-open: `[start, end)`.

**Indexes and constraints**
- Index on `(interviewer, start)`.
- Check constraint: `end > start`.
- The database guarantees that **no two non-CANCELLED slots of the same interviewer overlap**. Use an exclusion or range constraint where the database supports one. Otherwise, serialize writes per interviewer, for example by locking that interviewer's row before the check-then-insert. This is what makes the guarantee hold under concurrent writes (§9).
- Defence in depth, owned by M0/M3: at most one InterviewRound with status SCHEDULED per slot.

**Derived display state (not stored)**

| Shown as | Condition |
|---|---|
| `EXPIRED` | status is FREE and `start ≤ now` |
| `PAST` | status is BOOKED and `end ≤ now` |

The stored status never changes because time has passed.

---

## 4. API endpoints

All endpoints require authentication.

**Times.** Request and response times are ISO-8601 with an offset, for example `2026-12-14T10:00:00+05:30`. Responses always return UTC (`Z`) plus `campusTimezone`.

**Error body:** `{ "error": { "code": "SLOT_OVERLAP", "message": "...", "details": {...} } }`

### 4.1 Slot resource (shape)

```json
{
  "id": "slt_123",
  "interviewer": { "id": "usr_9", "name": "A. Rao", "active": true },
  "start": "2026-12-14T04:30:00Z",
  "end": "2026-12-14T05:30:00Z",
  "status": "BOOKED",
  "displayState": "BOOKED",
  "notes": "Room 2",
  "version": 3,
  "booking": { "roundId": "rnd_7", "candidateName": "S. Iyer", "roundNumber": 2 },
  "createdBy": "usr_4", "createdAt": "...", "updatedAt": "...",
  "cancelledBy": null, "cancelledAt": null, "cancelReason": null,
  "campusTimezone": "Asia/Kolkata"
}
```

`booking` is present only when the status is BOOKED. It is visible to HR and to the owning interviewer.

### 4.2 REST endpoints

| # | Method & path | Request | Success | Errors |
|---|---|---|---|---|
| 1 | `GET /api/slots` | Query: `interviewerId` (repeatable; HR only, otherwise forced to self), `from`, `to` (ISO dates or datetimes, interpreted in the campus timezone; default today to today + 7 days; range ≤ 62 days), `status` (repeatable FREE/BOOKED/CANCELLED; default FREE+BOOKED), `bookableOnly` (bool: FREE, future, active interviewer), `page`, `pageSize` (≤ 200), `sort` (`start` asc by default) | `200 { items: Slot[], page, pageSize, total }` | 400 VALIDATION_ERROR, 401, 403 |
| 2 | `GET /api/slots/{id}` | – | `200 Slot` | 401, 404 SLOT_NOT_FOUND (also returned to an interviewer asking for someone else's slot) |
| 3 | `POST /api/slots` | `{ interviewerId?, start, end, notes? }`. `interviewerId` is required for HR and must be omitted by an interviewer, or equal to self | `201 Slot` (status FREE, version 1) | 400 VALIDATION_ERROR, 403 FORBIDDEN, 409 SLOT_OVERLAP (`details.conflicts: [{id,start,end,status}]`), 422 SLOT_IN_PAST, 422 INVALID_INTERVIEWER (not found, not an INTERVIEWER, or inactive) |
| 4 | `POST /api/slots/batch` | `{ interviewerId?, slots: [{start,end,notes?}] }` (1–50 items) | `201 { items: Slot[] }` | Same as #3, **all-or-nothing**. `details.errors: [{index, code}]` covers both overlaps with existing slots and overlaps inside the batch |
| 5 | `PATCH /api/slots/{id}` | `{ version, start?, end?, notes? }` | `200 Slot` (version + 1) | 400, 403, 404, 409 SLOT_OVERLAP, 409 VERSION_CONFLICT, 409 SLOT_BOOKED (time change on a BOOKED slot), 409 SLOT_CANCELLED, 422 SLOT_IN_PAST (slot already started, or new start ≤ now) |
| 6 | `POST /api/slots/{id}/cancel` | `{ version, reason, cascade?: false }` | `200 Slot` (status CANCELLED) | 400 (reason missing), 403 (interviewer on a BOOKED slot, or `cascade` sent by a non-HR user), 404, 409 VERSION_CONFLICT, 409 SLOT_BOOKED (BOOKED and `cascade` is not true), 409 SLOT_CANCELLED, 422 SLOT_IN_PAST |

**Notes**
- `notes` may be edited on a BOOKED future slot. Only time changes are blocked.
- There is no DELETE endpoint. Slots are never hard-deleted, so the history stays intact.
- Changing the interviewer of an existing slot is not supported. Cancel it and create a new one instead.

### 4.3 Reservation interface for M3 (internal service, not exposed over HTTP)

These operations must be callable **inside the caller's transaction or unit of work**, so that an M3 action and the slot change commit or roll back together.

| Operation | Behaviour | Errors |
|---|---|---|
| `reserveSlot(slotId, roundId, actor) → Slot` | A single atomic compare-and-set: FREE → BOOKED, `version + 1`, **only if** status = FREE, `start > now`, and the interviewer is active. Implement it as one conditional update (for example `UPDATE … WHERE id=? AND status='FREE' AND start>now`, then check that one row was affected) or under a row lock. Never read-then-write without a lock. Emits SLOT_BOOKED | SLOT_NOT_FOUND, SLOT_NOT_AVAILABLE (`details.reason`: NOT_FREE / IN_PAST / INTERVIEWER_INACTIVE) |
| `releaseSlot(slotId, roundId, actor) → Slot` | BOOKED → FREE, `version + 1`. **Idempotent:** if the slot is already FREE, returns it unchanged. Emits SLOT_RELEASED | SLOT_NOT_FOUND, SLOT_CANCELLED |
| Reschedule (M3) | Call `reserveSlot(new)` first, then `releaseSlot(old)`, in one transaction. If the reserve fails, nothing changes | As above |

**Guarantee:** when N callers try `reserveSlot` on the same slot at the same time, exactly one succeeds and the other N−1 get SLOT_NOT_AVAILABLE. M3 shows those callers "This slot was just taken — pick another" and refreshes the picker.

**Picker query:** M3's slot picker calls `GET /api/slots?bookableOnly=true`.

---

## 5. Screens & UX

### 5.1 Availability screen (`/availability`)

Shown to the Interviewer (own slots) and to HR (all interviewers).

**Toolbar**
- View toggle: **Calendar | List**.
- Filters:
  - Interviewer: a multi-select, HR only. Interviewers see a fixed "Me".
  - Date range: presets Today / This week / Next 7 days / Custom.
  - Status: checkboxes, with FREE and BOOKED on by default.
- Filters are kept in the URL query string, so a view can be bookmarked or shared.

**Calendar view (week by default, with a day toggle)**
- Slots are coloured by status:
  - FREE: green.
  - BOOKED: blue, showing the candidate name and "R{n}".
  - CANCELLED: grey with strikethrough, shown only if that filter is on.
  - EXPIRED/PAST: faded.
- When HR selects several interviewers, the day view shows **one column per interviewer**. The week view colour-codes by interviewer and shows a legend.
- Click or drag on empty future time to open the **Create slot** dialog, pre-filled. The dialog snaps to 15-minute steps.
- Click a slot to open the **Slot detail panel**.
- Times are shown in the campus timezone, labelled (for example "IST"). If the browser's timezone is different, a banner says so.

**List view**
- Columns: Date, Start–End, Duration, Interviewer (HR only), Status, Candidate / Round (for BOOKED), Notes, Actions.
- Sorted by start. Paginated. Shows an empty state with a "Create slot" button when there are no results.

**Create slot dialog**
- Fields:
  - Interviewer (HR only; active interviewers only).
  - Date.
  - Start time.
  - End time, or a duration preset of 30, 45, 60 or 90 minutes.
  - Notes.
  - An optional **"Repeat for multiple slots"** helper: generate back-to-back slots of a given length across a time range, for example 10:00–13:00 in 60-minute slots. This produces a preview list and submits through the batch endpoint.
- Validation errors appear inline. On a 409 SLOT_OVERLAP, the conflicting slots are listed by time.

**Slot detail panel**

| Slot state | What the panel offers |
|---|---|
| FREE, future | Edit (times and notes) and Cancel (reason required). HR also gets **"Book candidate"**, which opens M3's booking flow with `slotId` pre-filled |
| BOOKED, future | A read-only time, plus the candidate, round and a link to the round (M3). Notes can be edited |
| BOOKED, future (Interviewer) | A notice: "This slot is booked. Contact HR to reschedule or cancel." |
| BOOKED, future (HR) | **Reschedule round** (goes to M3) and **Cancel slot and round** (a confirmation dialog that requires a reason and warns that the candidate and interviewer will be emailed, which sends `cascade=true`) |
| CANCELLED, EXPIRED or PAST | Read-only, with an audit summary: created by, cancelled by, and the reason |

**Conflict handling:** a 409 VERSION_CONFLICT shows "This slot changed since you opened it", reloads the slot, and keeps the user's edits so they can retry.

---

## 6. Business rules & validation

### 6.1 Slot validity (create and edit)

| Rule | Error |
|---|---|
| `start` and `end` are required and valid ISO-8601 values with an offset | VALIDATION_ERROR |
| `end > start`; duration is between 15 minutes and 8 hours | VALIDATION_ERROR |
| `start` and `end` are on 5-minute boundaries, with seconds = 0 | VALIDATION_ERROR |
| `start` and `end` fall on the same campus-local calendar date | VALIDATION_ERROR |
| `start > now`, and `start ≤ now + 90 days` | SLOT_IN_PAST / VALIDATION_ERROR |
| The interviewer exists, has role INTERVIEWER, and is active | INVALID_INTERVIEWER |
| No overlap with the same interviewer's FREE or BOOKED slots. Intervals are half-open, so back-to-back slots (10:00–11:00 and 11:00–12:00) are allowed. CANCELLED slots are ignored. On edit, the slot itself is excluded from the check | SLOT_OVERLAP |
| Different interviewers may have overlapping slots | – |

### 6.2 State machine

```
FREE ──reserveSlot (M3)──▶ BOOKED ──releaseSlot (M3)──▶ FREE
FREE ──cancel──▶ CANCELLED
BOOKED ──cancel (HR, cascade=true)──▶ CANCELLED   (the round is cancelled by M3 in the same transaction)
CANCELLED: terminal (no un-cancel; create a new slot instead)
```

- A slot stays **BOOKED** when its round is COMPLETED or NO_SHOW. It is a historical record and is not freed.
- Every write is a conditional update on `version` (PATCH and cancel) or on `status` (the reservation interface). A stale write fails with VERSION_CONFLICT or SLOT_NOT_AVAILABLE, so it never silently overwrites another change.

### 6.3 BOOKED slots (T2.4)

| Action on a future BOOKED slot | Interviewer | HR |
|---|---|---|
| Change start or end | Blocked (409 SLOT_BOOKED) | Blocked (409 SLOT_BOOKED). Use M3 **Reschedule round**, which moves the round to another FREE slot and frees this one |
| Edit notes | Allowed | Allowed |
| Cancel | Blocked (403, "contact HR") | Without `cascade`: 409 SLOT_BOOKED. With `cascade=true` and a reason: one transaction calls M3 `cancelRound(roundId, reason, actor)`, which sets the round to CANCELLED and makes M3 emit its change event so M6 emails the candidate and interviewer. The slot then becomes **CANCELLED**, not FREE, because the interviewer is no longer available. If any step fails, the whole action rolls back |
| Anything on a slot that has started or ended | Read-only (422 SLOT_IN_PAST) | Read-only (422 SLOT_IN_PAST) |

**Why block rather than cascade time edits:** silently moving a booked interview could leave the candidate with a time they never agreed to. Rescheduling stays an explicit HR action in M3, which sends the proper notifications.

### 6.4 Notifications

M2 sends no emails for FREE-slot changes, because no candidate is affected. Booked-slot changes always go through M3, which raises events to M6.

---

## 7. Permissions (per role)

| Capability | Interviewer | HR | Admin | Security |
|---|---|---|---|---|
| View slots | Own only | All | No access (403) | No access (403) |
| Create slot | Own only | For any active interviewer | 403 | 403 |
| Edit or cancel FREE future slot | Own only | Any | 403 | 403 |
| Edit notes on BOOKED future slot | Own only | Any | 403 | 403 |
| Cancel BOOKED slot (cascade) | 403 | Yes | 403 | 403 |
| See `booking` (candidate name, round) | Own slots | All | – | – |
| `reserveSlot` / `releaseSlot` | Internal only, called by M3 on HR actions | | | |

- An interviewer who asks for another interviewer's slot by id gets **404**, not 403, so they cannot learn which slot ids exist.
- An interviewer who sends `interviewerId` ≠ self on create or list gets **403**.

---

## 8. Audit events emitted

Each event is recorded through the M0 audit service as actor, action, entity (`Slot:{id}`), timestamp, plus details where M0 supports them.

| Action | When | Details |
|---|---|---|
| `SLOT_CREATED` | Create, or each item of a batch | interviewer, start, end, created via (single or batch) |
| `SLOT_UPDATED` | PATCH | before and after start, end and notes |
| `SLOT_CANCELLED` | Cancel | reason, prior status, `cascade`, roundId (if cascaded) |
| `SLOT_BOOKED` | `reserveSlot` | roundId |
| `SLOT_RELEASED` | `releaseSlot` (not on idempotent no-ops) | roundId |

Round-level events, such as ROUND_CANCELLED, are emitted by M3.

---

## 9. Edge cases

| Case | Behaviour |
|---|---|
| **Timezones** | UTC is stored. The UI and the `from`/`to` date filters use the single **campus timezone** (an M0/M1 setting). An input without an offset is rejected (VALIDATION_ERROR), never guessed. Durations are computed in UTC, so DST transitions (if the campus timezone has them) cannot produce wrong lengths. A wall-clock time that does not exist on a DST day is rejected |
| **Browser in another timezone** | Times are still shown in campus time, with a banner. The create dialog takes campus-local input and the client sends it with the campus offset |
| **Back-to-back slots** | Allowed (half-open intervals) |
| **Overlap with a CANCELLED slot** | Allowed; CANCELLED slots are ignored |
| **Concurrent creates or edits for the same interviewer** | The database-level constraint or per-interviewer lock (§3) ensures only one of two overlapping writes commits. The loser gets 409 SLOT_OVERLAP |
| **Edit racing a booking** | The PATCH conditional update requires `status = FREE AND version = ?`. If M3 booked the slot first, the PATCH fails with VERSION_CONFLICT (or SLOT_BOOKED). If the PATCH commits first, the reserve succeeds on the new times, which the HR picker reloads |
| **Two HR users booking the same slot** | `reserveSlot` compare-and-set: exactly one wins (§4.3) |
| **Cancel racing a booking** | The cancel is conditional on `version`. Whichever commits second gets VERSION_CONFLICT or SLOT_NOT_AVAILABLE |
| **Past or in-progress slots** | Cannot be created, edited, cancelled or booked. FREE past slots show as EXPIRED and are excluded from `bookableOnly` |
| **Slot starting in a few minutes** | Still editable or bookable while `start > now`. No minimum lead time (see Open questions) |
| **Interviewer deactivated (M1)** | Their slots stay as they are, but `reserveSlot` rejects them (INTERVIEWER_INACTIVE) and `bookableOnly` hides them. New slots cannot be created for them. Per M1 BR-9, deactivation is blocked while they have future BOOKED slots, and on deactivation their future FREE slots are set to CANCELLED through this module's service |
| **Batch with an internal overlap or one invalid item** | The whole batch is rejected, with per-index errors |
| **Large ranges** | The list is capped at a 62-day range and 200 items per page |

---

## 10. Acceptance criteria

1. An interviewer creates a FREE slot for themselves in the future → 201, status FREE, and a `SLOT_CREATED` audit row.
2. An interviewer who tries to create a slot for another interviewer gets 403. HR creating a slot for any active interviewer gets 201. Creating one for an inactive user or a non-interviewer gets 422 INVALID_INTERVIEWER.
3. Creating 10:30–11:30 when 10:00–11:00 (FREE or BOOKED) exists for the same interviewer → 409 SLOT_OVERLAP listing the conflicting slot. Creating 11:00–12:00 → 201. The same times for a different interviewer → 201.
4. Creating a slot that overlaps only a CANCELLED slot → 201.
5. A start in the past, `end ≤ start`, a duration under 15 minutes or over 8 hours, an unaligned minute, a cross-midnight slot, a start more than 90 days ahead, or a missing offset → the documented error each time.
6. 20 parallel create requests for overlapping times for one interviewer → exactly one is 201, the other 19 are 409.
7. A batch of 3 slots where the 3rd overlaps the 1st → 409, and no slots are created.
8. PATCH on a FREE future slot with the correct `version` → 200 and version + 1. With a stale `version` → 409 VERSION_CONFLICT.
9. PATCH changing the times of a BOOKED slot → 409 SLOT_BOOKED, for every role. PATCH changing only the notes of a BOOKED slot → 200.
10. Cancelling a FREE future slot without a reason → 400. With a reason → 200, status CANCELLED, and `cancelled_by`, `cancelled_at` and `cancel_reason` are set.
11. An interviewer cancelling their BOOKED slot → 403. HR cancelling it without `cascade` → 409 SLOT_BOOKED. HR with `cascade=true` → the slot is CANCELLED, the linked round is CANCELLED, an M3 change event is raised, and both audit rows exist. If the M3 call fails, neither change persists.
12. Any edit or cancel on a slot whose start ≤ now → 422 SLOT_IN_PAST.
13. `reserveSlot` on a FREE future slot → BOOKED. On a BOOKED, CANCELLED or past slot, or a slot of an inactive interviewer → SLOT_NOT_AVAILABLE, with the right reason.
14. 10 concurrent `reserveSlot` calls on the same slot → exactly 1 success and 9 SLOT_NOT_AVAILABLE. The slot is linked to only one SCHEDULED round.
15. `releaseSlot` on a BOOKED slot → FREE. Calling it again → unchanged success (idempotent), with no duplicate audit row.
16. An interviewer's `GET /api/slots` returns only their own slots, even when `interviewerId` names someone else (403). `GET /api/slots/{otherId}` → 404.
17. Admin and Security get 403 on every `/api/slots*` endpoint.
18. The list filters by interviewer, date range (campus-local day boundaries) and status give correct results. By default, CANCELLED is hidden and the range is today to today + 7 days.
19. The calendar shows FREE, BOOKED and CANCELLED in distinct styles, with the candidate and round on BOOKED slots. HR's day view shows one column per selected interviewer.
20. A slot created at 10:00 campus time from a browser in another timezone is stored as the correct UTC instant and shown as 10:00 campus time.
21. `bookableOnly=true` returns only FREE, future slots of active interviewers.

---

## 11. Task mapping

| Task | Covered by |
|---|---|
| T2.1 Slot CRUD API with per-interviewer overlap validation | §3, §4.2 (#1–#6), §6.1, §6.2, §9 (concurrency); AC 1–8, 10, 12 |
| T2.2 Interviewers manage their own slots, HR anyone's | §7, §4.2 notes; AC 2, 16, 17 |
| T2.3 Calendar and list views with filters | §5, §4.2 #1; AC 18–21 |
| T2.4 Rules for editing or cancelling BOOKED slots | §6.3, §4.3 (reservation interface for M3); AC 9, 11, 13–15 |

---

## 12. Assumptions

1. **Timezone.** A single campus timezone setting, defaulting to `Asia/Kolkata` (the DPDP context implies India). It is used for display and for the meaning of date filters.
2. **Slot sizes.** 5-minute alignment, a 15-minute step in the UI, 15 minutes to 8 hours per slot, no crossing of campus-local midnight, and up to 90 days ahead.
3. **Overlap scope.** Only the same interviewer's FREE and BOOKED slots count. Intervals are half-open. No buffer between slots.
4. **One slot, one round.** A slot holds exactly one round (one candidate, one interviewer). Panel interviews are out of scope.
5. **Booked slots.** Time changes are blocked; rescheduling goes through M3. Only HR can cascade-cancel a booked slot, and the result is CANCELLED, not FREE. Interviewers must ask HR.
6. **History.** Slots are never hard-deleted. CANCELLED is terminal. BOOKED slots stay BOOKED after the round is completed or marked no-show.
7. **No reassignment.** A slot's interviewer cannot be changed.
8. **Notifications.** M2 sends no notifications for FREE-slot changes, including HR editing an interviewer's slot.
9. **Admin and Security.** They have no access to slots, consistent with the plan's role-separated screens and V4.
10. **Bulk creation.** Handled by a batch endpoint plus a "split range into slots" helper. True recurrence (for example "every Monday") is not included.
11. **Interviewer list.** It comes from M1's user listing, filtered to active INTERVIEWER users.

---

## 13. Open questions

1. Should interviewers be able to cancel their own **BOOKED** slots, for example when sick? The rule could cascade and notify HR, the way HR's cascade-cancel does, or stay blocked as it is now.
2. Should **Admin** have HR-equivalent (or read-only) access to slots?
3. Is **recurring availability** needed (for example "every Tue/Thu 10:00–13:00 for 4 weeks"), or is the batch helper enough?
4. Is there a standard interview length, or a **minimum lead time** (for example no booking or editing within 2 hours of the start)? Should there be a **buffer** between consecutive slots?
5. When HR creates, edits or cancels a FREE slot for an interviewer, should that interviewer get an email or in-app notice?
6. ~~Interviewer deactivation~~ **Resolved** (README D5): see M1 BR-9.
