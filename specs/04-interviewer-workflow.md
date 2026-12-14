# M4 — Interviewer workflow

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` (module 4)
Tasks: T4.1 – T4.5 in [`../tasks.md`](../tasks.md) · Delivery phase 2

---

## 1. Purpose & scope

Give interviewers what they need to run their rounds and record outcomes, and keep the candidate's "interview complete" state correct, because the security desk (M5) and the overstay job (M6) depend on it.

**In scope**
- "My rounds" screen: upcoming rounds, rounds that need an outcome, recent past rounds (T4.1).
- Read-only candidate detail for interviewers (T4.2).
- Mark a round COMPLETED with an optional result (PASS / FAIL / HOLD) and optional feedback (T4.3).
- Mark a round NO_SHOW (T4.4).
- Candidate completion logic and the completion timestamp, including what happens to remaining rounds after a FAIL (T4.5).
- Correcting an outcome after it was recorded.

**Out of scope**
- Creating, booking, rescheduling or cancelling rounds and slots (M2, M3).
- Sending emails and the overstay alert (M6). M4 only emits events.
- Check-in, check-out and the campus lists (M5).
- The data model itself, the derived candidate state and the audit service (M0). M4 asks M0 for the fields in section 3.

## 2. Dependencies

| Depends on | What M4 uses |
|---|---|
| M0 Foundation | `InterviewRound`, `Candidate`, `Slot`, `CampusVisit`, `User`, `Settings` tables; derived candidate state (T0.4); audit service (T0.7); private file storage and short-lived signed links (T0.5) |
| M1 Auth | Logged-in user and role; `INTERVIEWER` role guard; deactivated users cannot log in |
| M2 Slots | A round's interviewer is the interviewer of its slot (`InterviewRound.slot → Slot.interviewer`) |
| M3 Scheduling | The shared "cancel round" operation (T3.5), used to cancel remaining rounds after a FAIL. M3 must also call M4's `recomputeCandidateState` after it books, reschedules or cancels a round |
| M5 Security desk | Reads `Candidate.interviewCompletedAt` for the "Interview done, still on campus" list |
| M6 Jobs | Overstay checker reads `Candidate.interviewCompletedAt`; notifications consume M4's events |

**Shared function (owned by M0, see 00-foundation §4):** `recomputeCandidateState(candidateId, tx)`. It is the only code that sets or clears the candidate's completion fields. Section 6.3 of this spec defines its completion rules, and M0 adopts them. M3 calls it after any round change; M4 calls it after every outcome.

## 3. Data additions

M4 does not redefine the plan's core entities. It asks M0 to add these fields (names are proposals; M0's spec is authoritative).

| Entity | Field | Type | Notes |
|---|---|---|---|
| InterviewRound | `outcomeRecordedAt` | timestamp, null | Set when the status becomes COMPLETED or NO_SHOW |
| InterviewRound | `outcomeRecordedBy` | User id, null | The assigned interviewer who recorded it |
| InterviewRound | `noShowNote` | text (≤ 1000), null | Optional note on NO_SHOW |
| InterviewRound | `cancelReason` | enum, null | `HR_CANCELLED` (M3) or `AUTO_AFTER_FAIL` (M4) |
| InterviewRound | `lastCorrectedAt` | timestamp, null | Set by a correction (section 6.4) |
| InterviewRound | `version` | integer | Optimistic concurrency; increments on every change |
| Candidate | `interviewCompletedAt` | timestamp, null | **The completion timestamp.** M5 and M6 read it |
| Candidate | `completionReason` | enum, null | `LAST_ROUND_DONE` or `REJECTED_MIDWAY` |
| Settings | `outcomeCorrectionWindowHours` | integer, default 24 | How long an interviewer can correct an outcome |

`feedback` (already on InterviewRound) is limited to 5000 characters and is stored encrypted at rest as PII-adjacent data (T0.6).

## 4. API endpoints

All endpoints need an authenticated session. All responses are JSON. Times are ISO-8601 in UTC; the UI shows campus local time.

### 4.1 `GET /api/interviewer/rounds` — my rounds (T4.1)

Query: `scope` = `upcoming` (default) | `needs_outcome` | `past`; optional `from`, `to` (dates); `page`, `pageSize` (default 50, max 200).

| Scope | Rounds returned (always only where `slot.interviewer = me`) | Order |
|---|---|---|
| `upcoming` | status SCHEDULED, slot start ≥ now | start ascending |
| `needs_outcome` | status SCHEDULED, slot start < now | start ascending |
| `past` | status COMPLETED, NO_SHOW or CANCELLED, slot start in the last 30 days (or `from`/`to`) | start descending |

Response `200`:
```json
{
  "items": [{
    "roundId": "r_1", "roundNumber": 2, "totalRounds": 3,
    "status": "SCHEDULED", "result": null,
    "slot": { "id": "s_9", "start": "2026-12-14T05:30:00Z", "end": "2026-12-14T06:30:00Z" },
    "candidate": { "id": "c_4", "name": "A. Kumar", "position": "Backend Engineer", "derivedState": "CHECKED_IN" },
    "canRecordOutcome": true, "canCorrect": false, "version": 3
  }],
  "page": 1, "pageSize": 50, "total": 1
}
```
Errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN_ROLE` (not INTERVIEWER), `422 VALIDATION_ERROR` (bad scope or dates).

### 4.2 `GET /api/interviewer/candidates/{candidateId}` — candidate detail (T4.2)

Allowed only if the caller is the interviewer on at least one round of this candidate (any status).

Response `200`:
```json
{
  "id": "c_4", "name": "A. Kumar", "position": "Backend Engineer",
  "derivedState": "CHECKED_IN",
  "photoUrl": "<signed link, expires in 5 min, or null if purged>",
  "rounds": [
    { "roundId": "r_0", "roundNumber": 1, "interviewerName": "B. Rao", "start": "...", "status": "COMPLETED", "result": "PASS", "feedback": null, "isMine": false },
    { "roundId": "r_1", "roundNumber": 2, "interviewerName": "Me", "start": "...", "status": "SCHEDULED", "result": null, "feedback": null, "isMine": true }
  ],
  "interviewCompletedAt": null
}
```
- Not returned: email, phone, ID document type or file, verification photos, gate decisions.
- `feedback` is filled only for the caller's own rounds (see Open question Q3).

Errors: `401`, `403 FORBIDDEN_ROLE`, `403 NOT_ASSIGNED_INTERVIEWER`, `404 CANDIDATE_NOT_FOUND`.

### 4.3 `POST /api/rounds/{roundId}/complete` — mark COMPLETED (T4.3)

Request:
```json
{ "result": "PASS | FAIL | HOLD | null", "feedback": "string or null", "version": 3 }
```
Response `200`: the updated round, plus `candidate` `{ id, derivedState, interviewCompletedAt, completionReason }` and `autoCancelledRoundIds` (non-empty only after a FAIL).

### 4.4 `POST /api/rounds/{roundId}/no-show` — mark NO_SHOW (T4.4)

Request: `{ "note": "string or null", "version": 3 }`
Response `200`: same shape as 4.3 (`autoCancelledRoundIds` is always empty).

### 4.5 `PATCH /api/rounds/{roundId}/outcome` — correct an outcome

Request:
```json
{ "status": "COMPLETED | NO_SHOW", "result": "PASS | FAIL | HOLD | null", "feedback": "string or null",
  "correctionReason": "string, required, 5–500 chars", "version": 4 }
```
Response `200`: same shape as 4.3.

### 4.6 Error codes for 4.3 – 4.5

| HTTP | Code | When |
|---|---|---|
| 401 | `UNAUTHENTICATED` | No session |
| 403 | `FORBIDDEN_ROLE` | Caller is not INTERVIEWER (Admin and HR included) |
| 403 | `NOT_ASSIGNED_INTERVIEWER` | Caller is not the round's slot interviewer |
| 404 | `ROUND_NOT_FOUND` | Unknown round id |
| 409 | `ROUND_NOT_SCHEDULED` | 4.3 / 4.4 on a round that is not SCHEDULED |
| 409 | `ROUND_NOT_RESOLVED` | 4.5 on a round that is not COMPLETED or NO_SHOW |
| 409 | `VERSION_CONFLICT` | `version` does not match; the client reloads |
| 422 | `ROUND_NOT_STARTED` | 4.3 / 4.4 before the slot start time |
| 422 | `CORRECTION_WINDOW_CLOSED` | 4.5 after `outcomeRecordedAt + outcomeCorrectionWindowHours` |
| 422 | `VALIDATION_ERROR` | Bad enum, feedback > 5000 chars, note > 1000 chars, missing or short `correctionReason`, `result` sent with `status: NO_SHOW` |

## 5. Screens & UX

### 5.1 My rounds (T4.1)
- Default landing page for the INTERVIEWER role.
- Three tabs: **Needs outcome** (with a count badge, shown first when not empty), **Upcoming**, **Past (30 days)**.
- Each row shows the date and time, round "2 of 3", candidate name, position, a gate-status chip (Not arrived / On campus / Rejected at gate / Checked out, from the derived state) and actions.
- Actions on rows where `canRecordOutcome` is true: **Complete** and **No-show**. Before the slot start, both are disabled with the tooltip "Available from <start time>".
- Upcoming is grouped by day, with "Today" first. Empty states: "No upcoming rounds" or "Nothing waiting for an outcome".
- The page refreshes on focus and every 60 s, so gate status stays current.

### 5.2 Candidate detail (T4.2)
- Opened from a row. Read-only: no edit controls for candidate data.
- Shows the registered photo (signed link; after the retention purge, a placeholder that reads "Photo removed under the retention policy"), name, position and gate status.
- A rounds timeline lists all rounds with number, interviewer, time, status and result. The caller's own rounds show feedback and the outcome actions.
- A banner appears when the candidate is complete: "Interview complete at 14:05 (all rounds done)" or "(rejected in round 1)".

### 5.3 Complete dialog (T4.3)
- Result: radio buttons PASS / FAIL / HOLD, plus "No result" (see Q1). Feedback: multiline text with a 5000-char counter.
- Choosing **FAIL** while the candidate has other SCHEDULED rounds shows a warning: "This ends the candidate's interviews. N remaining round(s) will be cancelled and their slots freed." The confirm button then reads "Fail and end interviews".
- If the candidate is not checked in, an info note says "Candidate has not checked in at the gate." This does not block the action.

### 5.4 No-show dialog (T4.4)
- Optional note. If the candidate's derived state is CHECKED_IN, a warning says "The gate shows this candidate on campus. Confirm they did not attend this round."

### 5.5 Correct outcome
- An "Edit outcome" link appears on the caller's resolved rounds while the correction window is open, with "Editable until <time>".
- The form is the same as the Complete dialog, with a status toggle (Completed / No-show) and a required "Reason for change".

Phone and tablet browsers must be supported (responsive layout); no camera is needed for M4.

## 6. Business rules

### 6.1 Round state transitions

| From | To | Who / trigger | Preconditions | Side effects |
|---|---|---|---|---|
| SCHEDULED | COMPLETED | Assigned interviewer, 4.3 | now ≥ slot start; `version` matches | Set `result`, `feedback`, `outcomeRecordedAt/By`. If `result = FAIL`, apply 6.2. Then `recomputeCandidateState` |
| SCHEDULED | NO_SHOW | Assigned interviewer, 4.4 | now ≥ slot start; `version` matches | Set `noShowNote`, `outcomeRecordedAt/By`. Other rounds are **not** touched. Then `recomputeCandidateState` |
| SCHEDULED | CANCELLED | System, as a side effect of a FAIL (6.2) | Round is another SCHEDULED round of the same candidate | `cancelReason = AUTO_AFTER_FAIL`; slot freed through M3's cancel operation |
| SCHEDULED | CANCELLED | HR (M3, T3.5) | — | Owned by M3; M3 calls `recomputeCandidateState` |
| COMPLETED ↔ COMPLETED (new result or feedback), COMPLETED ↔ NO_SHOW | | Assigned interviewer, 4.5 | Within the correction window | See 6.4 |
| COMPLETED / NO_SHOW | SCHEDULED | — | **Not allowed** through any API (see Q4) | — |
| CANCELLED | any | — | **Not allowed**; HR books a new round instead | — |

- The slot of a COMPLETED or NO_SHOW round stays BOOKED as a historical record.
- Rounds do not have to be resolved in round-number order. An interviewer can resolve round 2 before round 1.
- Every transition is a conditional update (`WHERE id = ? AND version = ?`, plus `status = SCHEDULED` for 4.3 and 4.4). The round update, the auto-cancellations, the slot frees, the candidate completion update and the audit rows all commit in **one transaction**.

### 6.2 FAIL partway — remaining rounds

When a round is COMPLETED with `result = FAIL`:
1. Every other round of the candidate with status **SCHEDULED**, whatever its round number or time, becomes **CANCELLED** with `cancelReason = AUTO_AFTER_FAIL`.
2. Each cancelled round's slot is freed (FREE) through the same operation as an HR cancel (M3 T3.5), so M2's slot rules apply.
3. Rounds already COMPLETED, NO_SHOW or CANCELLED are not changed.
4. An event `round.cancelled` with `reason = AUTO_AFTER_FAIL` is emitted for each cancelled round (contract in 06 §4). M6 notifies the **affected interviewer** that the round is cancelled. The candidate is **not** emailed about the auto-cancellation, because that would reveal the rejection before HR communicates it (see Q2). HR sees it on the dashboard (M7).
5. The candidate completes with `completionReason = REJECTED_MIDWAY` (6.3).

### 6.3 Candidate completion rules (`recomputeCandidateState`)

Only rounds with status other than CANCELLED count; call them **active rounds**.

| Situation | Result |
|---|---|
| Any active round has `result = FAIL` | **Complete**, reason `REJECTED_MIDWAY` |
| No active round is SCHEDULED, and at least one active round is COMPLETED or NO_SHOW | **Complete**, reason `LAST_ROUND_DONE` |
| At least one active round is SCHEDULED and none is FAIL | **Not complete** |
| No active rounds (all cancelled by HR, or none booked) | **Not complete**; `interviewCompletedAt` cleared |

Timestamp rules:
- Not complete → complete: `interviewCompletedAt = now` (server time at commit), `completionReason` set, event `candidate.interview_completed` emitted.
- Already complete and still complete: **the timestamp is kept**. Only `completionReason` is updated if it changed (for example, a correction to FAIL). This keeps the overstay clock stable.
- Complete → not complete (for example, HR books a new round after a HOLD): `interviewCompletedAt` and `completionReason` are cleared and `candidate.interview_reopened` is emitted. A later completion sets a fresh timestamp. Whether M6 alerts again for the same visit is M6's rule ("each visit is alerted only once").

How results affect completion:
- **PASS / no result**: the round is done; the candidate continues to any remaining SCHEDULED rounds.
- **HOLD**: the round counts as done, exactly like PASS. A HOLD does not stop or cancel later rounds. If HOLD is the last open round, the candidate becomes complete with `LAST_ROUND_DONE`; the HOLD decision is for HR to follow up, and HR can book another round, which reopens the candidate.
- **FAIL**: ends the candidate's interviews immediately (6.2).
- **NO_SHOW**: the round counts as resolved, but it is **not** a rejection, and remaining SCHEDULED rounds stay as they are (HR may reschedule or cancel). If NO_SHOW leaves no SCHEDULED rounds, the candidate is complete with `LAST_ROUND_DONE`. If the candidate never checked in, this has no effect at the gate, because the overstay rule also requires a check-in.

The derived candidate state (M0, T0.4) shows `INTERVIEW_COMPLETE` when `interviewCompletedAt` is set and there is an open check-in. How a completed candidate who never checked in is shown is M0's decision.

### 6.4 Correcting an outcome

- **Who:** only the interviewer assigned to the round. HR and Admin cannot change outcomes (Q4 covers an escape hatch).
- **When:** within `outcomeCorrectionWindowHours` (default 24 h) of `outcomeRecordedAt`. The window does not restart after a correction.
- **What can change:** `result`, `feedback`, and the status between COMPLETED and NO_SHOW. A round cannot go back to SCHEDULED.
- **Reason:** required, and stored in the audit entry with the before and after values.
- **Effects:**
  - Changing to FAIL from anything else applies 6.2 to rounds that are still SCHEDULED, then recomputes.
  - Changing from FAIL to anything else does **not** restore auto-cancelled rounds, because their slots may already be rebooked. The response and the UI tell the interviewer: "Cancelled rounds are not restored; ask HR to rebook." The candidate is recomputed: if no SCHEDULED rounds remain, they stay complete (reason becomes `LAST_ROUND_DONE`, timestamp kept).
  - Feedback-only changes do not touch completion.

## 7. Permissions

| Action | INTERVIEWER (assigned) | INTERVIEWER (other) | HR | ADMIN | SECURITY |
|---|---|---|---|---|---|
| List own rounds (4.1) | Yes | Own only | No | No | No |
| Candidate detail, interviewer view (4.2) | Yes, if they have any round with the candidate | No | No (uses the M3 detail screen) | No | No |
| Complete / No-show (4.3, 4.4) | Yes | No | No | No | No |
| Correct outcome (4.5) | Yes, within the window | No | No | No | No |
| See round results | Yes, all rounds of their candidates | — | Yes, through M3 or M7 | Yes, through M7 | No |
| See round feedback | Own rounds only | — | Yes, through M3 | Yes, through M7 | No |

- "Assigned" means `round.slot.interviewer = caller` **at request time**. After an HR reschedule to another interviewer's slot, the previous interviewer loses access to the round.
- Permission checks are enforced in the API, not only by hiding buttons.

## 8. Events & audit events emitted

Events are published after the transaction commits. M6 and M7 consume them.

| Event | Payload | Consumers |
|---|---|---|
| `round.completed` | roundId, candidateId, interviewerId, result, at | M7 dashboard |
| `round.no_show` | roundId, candidateId, interviewerId, at | M7; HR may reschedule |
| `round.cancelled` (`reason = AUTO_AFTER_FAIL`) | as in 06 §4, plus `triggering_round_id` | M6 (emails the affected interviewer only), M7 |
| `round.outcome_corrected` | roundId, before, after, reason | M7 |
| `candidate.interview_completed` | candidateId, interviewCompletedAt, completionReason | M5 list, M6 overstay job |
| `candidate.interview_reopened` | candidateId, at | M5, M6 |

Audit entries go through the M0 audit service. The actor is the interviewer; for system side effects the actor is the interviewer who triggered them, with `via: AUTO_AFTER_FAIL`.

| Action | Entity |
|---|---|
| `ROUND_COMPLETED` (includes result) | InterviewRound |
| `ROUND_NO_SHOW` | InterviewRound |
| `ROUND_AUTO_CANCELLED` | InterviewRound |
| `SLOT_FREED` | Slot |
| `ROUND_OUTCOME_CORRECTED` (before, after, reason) | InterviewRound |
| `CANDIDATE_INTERVIEW_COMPLETED` / `CANDIDATE_INTERVIEW_REOPENED` | Candidate |

Feedback text is **not** copied into the audit log; only a "feedback changed" flag is recorded, so the log holds no free-text PII.

## 9. Edge cases

| Case | Behaviour |
|---|---|
| Two tabs or a double click submit Complete | The second request gets `409 ROUND_NOT_SCHEDULED` or `VERSION_CONFLICT`; nothing is applied twice |
| HR reschedules the round while the interviewer has the dialog open | Submit fails with `403 NOT_ASSIGNED_INTERVIEWER` (new interviewer) or `409 VERSION_CONFLICT`; the UI reloads |
| Round 1 FAIL while round 2's interviewer is completing round 2 at the same moment | Transactions serialize on the candidate's rounds. Whichever commits first wins. If FAIL commits first, round 2 is CANCELLED and the second request gets `409`. If round 2 commits first, it stays COMPLETED and only the remaining rounds are cancelled |
| FAIL in the last round | No rounds to cancel; complete with reason `REJECTED_MIDWAY` |
| HOLD in round 1 of 3 | The candidate continues; not complete |
| NO_SHOW in round 1, rounds 2–3 still SCHEDULED | Not complete; rounds 2–3 untouched |
| All rounds NO_SHOW, never checked in | Complete (`LAST_ROUND_DONE`); never appears on the overstay list because there is no check-in |
| Candidate rejected at the gate (`REJECTED_AT_GATE`) | Rounds stay SCHEDULED until the interviewer marks NO_SHOW or HR cancels them. The UI shows the "Rejected at gate" chip |
| Outcome recorded before check-in | Allowed with an info note; completion is recorded anyway |
| Round recorded hours or days late | Allowed. `interviewCompletedAt` is the time of recording, not the slot end (see Assumption A5) |
| HR cancels the last SCHEDULED round of a candidate whose other rounds are done | M3 calls `recomputeCandidateState` → complete |
| HR books a new round for a complete candidate | Reopened; timestamp cleared |
| Interviewer deactivated with rounds pending | They cannot log in; HR reschedules the rounds to another interviewer (M3) |
| Photo purged by retention | Detail screen shows the placeholder; outcomes can still be recorded and corrected |
| Feedback with HTML or script | Stored as plain text and escaped on render |

## 10. Acceptance criteria

1. **AC1 (T4.1)** An interviewer sees only rounds whose slot belongs to them. Rounds of another interviewer never appear in any tab or API response.
2. **AC2 (T4.1)** A SCHEDULED round whose start has passed appears under "Needs outcome" and not under "Upcoming".
3. **AC3 (T4.2)** `GET /api/interviewer/candidates/{id}` returns 403 for an interviewer with no round for that candidate, and never includes email, phone or ID-document fields.
4. **AC4 (T4.2)** The photo link expires (a request after expiry fails) and is null after the retention purge.
5. **AC5 (T4.3)** Completing before slot start returns `422 ROUND_NOT_STARTED`; completing at or after start returns 200 with status COMPLETED, `outcomeRecordedBy` = caller, and an audit row `ROUND_COMPLETED`.
6. **AC6 (T4.3)** HR, Admin, Security and a non-assigned interviewer each get 403 on complete, no-show and correct.
7. **AC7 (T4.3)** Completing an already COMPLETED round returns 409 and changes nothing.
8. **AC8 (T4.4)** NO_SHOW on round 1 of 2 leaves round 2 SCHEDULED and the candidate not complete.
9. **AC9 (T4.5)** Two rounds: completing round 1 PASS leaves `interviewCompletedAt` null; completing round 2 PASS sets it to the commit time with reason `LAST_ROUND_DONE`, and the candidate appears in M5's "Interview done, still on campus" list if checked in.
10. **AC10 (T4.5)** Three rounds: round 1 FAIL → rounds 2 and 3 become CANCELLED with `AUTO_AFTER_FAIL`, their slots become FREE, the candidate is complete with reason `REJECTED_MIDWAY`, and `ROUND_AUTO_CANCELLED` and `SLOT_FREED` audit rows exist. The candidate gets no email.
11. **AC11 (T4.5)** HOLD on the last open round makes the candidate complete; HOLD on round 1 of 2 does not.
12. **AC12 (T4.5)** A correction that keeps the candidate complete does not change `interviewCompletedAt`.
13. **AC13 (correction)** A correction after the window returns `422 CORRECTION_WINDOW_CLOSED`. A correction without a reason returns 422. A correction from FAIL to PASS does not restore cancelled rounds.
14. **AC14 (atomicity)** If freeing a slot fails during a FAIL, the whole operation rolls back: the round stays SCHEDULED and no rounds are cancelled.
15. **AC15 (concurrency)** Two parallel completes of the same round: exactly one succeeds.

## 11. Task mapping

| Task | Covered by |
|---|---|
| T4.1 My upcoming rounds | 4.1, 5.1, AC1–AC2 |
| T4.2 Candidate detail (read-only) | 4.2, 5.2, 7, AC3–AC4 |
| T4.3 Mark COMPLETED with result and feedback | 4.3, 4.5, 5.3, 5.5, 6.1, 6.4, AC5–AC7, AC12–AC13 |
| T4.4 Mark NO_SHOW | 4.4, 5.4, 6.1, AC8 |
| T4.5 Candidate completion logic and timestamp | 3, 6.2, 6.3, 8, AC9–AC11, AC14–AC15 |

## 12. Assumptions

- **A1** Result is optional, as the plan says ("optional result or feedback"). A COMPLETED round with no result is treated like PASS for progression. See Q1.
- **A2** Outcomes can be recorded only from slot start time onward, with no upper limit.
- **A3** Check-in at the gate is not required to record an outcome; the UI warns instead.
- **A4** HOLD is a "done" round and does not block or cancel later rounds.
- **A5** `interviewCompletedAt` is the time the last outcome was recorded, not the slot end time. This matches how the overstay job measures "since completion".
- **A6** NO_SHOW never cancels other rounds; HR decides what to do.
- **A7** After a FAIL, only the affected interviewers are notified of auto-cancellations; the candidate is not emailed.
- **A8** Corrections are limited to the assigned interviewer within 24 h (admin-configurable) and cannot reopen a round to SCHEDULED.
- **A9** Interviewers see results of all rounds of their candidates but feedback only for their own rounds.
- **A10** The interviewer detail view hides contact details and ID documents (data minimisation under DPDP).
- **A11** M4 needs no new admin screens apart from the `outcomeCorrectionWindowHours` setting, which M1's settings screen (T1.4) should show.

## 13. Open questions

- **Q1** Should a result be **mandatory** when marking COMPLETED? The plan says optional, but completion logic depends on FAIL, so we recommend making it mandatory.
- **Q2** After a FAIL, should the candidate get an automatic cancellation email for the remaining rounds, or should HR always communicate the rejection?
- **Q3** Should interviewers see other interviewers' **feedback** for the same candidate (helps continuity, risks bias), or only the results?
- **Q4** Is an HR or Admin override needed to fix an outcome after the correction window, or to reopen a round recorded by mistake? If yes, which role, and does it need a second approver?
- **Q5** Should HOLD on the last round keep the candidate "not complete" until HR decides, rather than completing them? That would delay the overstay alert, so we chose to complete them.
