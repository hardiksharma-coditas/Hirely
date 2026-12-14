# M5 — Security Desk

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` · Tasks: T5.1–T5.8 in [`../tasks.md`](../tasks.md) · Delivery phase 3

---

## 1. Purpose & scope

The gate guard uses this module to check candidates in and out of the single campus gate. It covers:

- **Search** today's scheduled candidates (T5.1).
- **Verify** a candidate. The guard captures or uploads a **live photo** and the **ID** the candidate presents. These show side by side with the **registered photo and ID document HR uploaded**, and the guard decides by eye. There is **no automated face matching or OCR** (T5.2).
- **Approve**: a `Verification` with decision APPROVED, plus a new `CampusVisit` with the check-in time (T5.3).
- **Reject**: a `Verification` with decision REJECTED, a reason and the photos, plus an event so that HR is notified (T5.4).
- **On campus now** list (T5.5) and the **Interview done, still on campus** list, with time since completion and the overstay flag (T5.6).
- **Check-out** (T5.7).
- A **mobile-first layout** for tablet and phone browsers, with camera capture and permission handling (T5.8).

**Out of scope** (owned elsewhere):

| Concern | Owner |
|---|---|
| Data model, private file storage and signed URLs, audit service, derived candidate state | M0 |
| Login, sessions, RBAC middleware, Settings screen | M1 |
| Marking rounds complete or no-show, and the completion timestamp | M4 |
| Gate-rejection email to HR, the overstay checker job, in-app alert storage and delivery, the retention purge | M6 |
| HR's view of gate rejections, the audit log viewer | M7 |

## 2. Dependencies

| Dependency | What M5 needs from it |
|---|---|
| M0 data model | `Candidate`, `InterviewRound`, `Slot`, `User`, `Verification`, `CampusVisit`, `AuditLog`, `Settings` (names as in the plan's "Core data model") |
| M0 derived state | `SCHEDULED → CHECKED_IN → INTERVIEW_COMPLETE → CHECKED_OUT`, `REJECTED_AT_GATE`. M5 reads it and never stores its own copy |
| M0 file storage | Store gate images privately, issue short-lived signed URLs for registered and gate images, and report "file purged" |
| M0 audit service | `audit(actor, action, entity, timestamp, metadata)` |
| M0 event or outbox mechanism | Publish domain events after the transaction commits (see §8) |
| M1 | An authenticated session with role `SECURITY`, RBAC guard, and the common error envelope |
| M1 Settings (T1.4) | `overstayThresholdMinutes` (default 15) and the campus timezone (see Assumptions) |
| M4 (T4.5) | The candidate's interview-completion timestamp, called `completedAt` here (the field name is set by M0) |
| M6 | Consumes `gate.rejected` (HR email, T6.4). Runs the overstay job, which sets `CampusVisit.overstayAlertSentAt` and creates in-app alerts. Exposes the security alert feed M5 renders (T6.6) |

## 3. Data additions

M5 proposes these fields to M0 and doesn't redefine the core entities. Everything not listed here is used exactly as the plan's data model defines it.

**Verification** (beyond: id, candidate, guard, live photo, ID photo, decision, reason, timestamp)

| Field | Type | Notes |
|---|---|---|
| `reasonCode` | enum, nullable | Required when REJECTED: `FACE_MISMATCH`, `ID_DETAILS_MISMATCH`, `NO_ID_PRESENTED`, `ID_DAMAGED_OR_SUSPECT`, `NOT_SCHEDULED`, `OTHER`. The plan's `reason` field holds the free-text detail |
| `priorRejectionAcknowledged` | boolean | True when an APPROVED decision follows an earlier REJECTED one on the same day (§6.1) |
| `campusVisitId` | FK, nullable | Set on APPROVED: the visit this verification opened |
| `idempotencyKey` | string, unique per guard | Stops a retried request from creating a duplicate row |
| `livePhotoPurgedAt`, `idPhotoPurgedAt` | timestamp, nullable | Set by the M6 purge. The row itself is kept |

**CampusVisit** (beyond: id, candidate, check-in time, check-out time, overstay alert sent at)

| Field | Type | Notes |
|---|---|---|
| `checkInVerificationId` | FK | The APPROVED verification that opened the visit |
| `checkedInBy`, `checkedOutBy` | FK User | The guards involved |
| `checkoutType` | enum, nullable | `NORMAL` (interview complete) or `EARLY` (checked out before completion) |
| `checkoutNote` | string ≤ 500, nullable | Required when `EARLY` |

**Constraint:** at most **one open CampusVisit per candidate**, where check-out time is null. Enforce this in the database, for example with a partial unique index.

## 4. API endpoints

- All paths sit under `/api/security`, require an authenticated user with role `SECURITY`, and return M1's common error envelope `{ "error": { "code", "message", "details" } }`.
- Times are ISO-8601 UTC. Every list response includes `serverTime` so the client can work out elapsed times without trusting the device clock.
- Signed URLs come from M0 and expire after **5 minutes** (see Assumptions).

Common errors on every endpoint: `401 UNAUTHENTICATED`, `403 FORBIDDEN` (wrong role), `429 RATE_LIMITED`.

### 4.1 Search today's candidates (T5.1)
`GET /api/security/candidates/today?q={text}&state={derivedState}`

- `q` (optional, at least 2 characters) matches a name substring, the email, the **last 4 digits of the phone**, or the exact candidate id. Matching ignores case and accents.
- `state` (optional) is one of `SCHEDULED | CHECKED_IN | INTERVIEW_COMPLETE | CHECKED_OUT | REJECTED_AT_GATE`.
- The scope is candidates with at least one `InterviewRound` that isn't CANCELLED and whose slot starts on **today's campus-local date**.
- Results sort by the earliest round start time today, then by name. There is no paging: a single gate expects at most a few hundred results (see Assumptions).

```json
200 {
  "serverTime": "2026-12-13T04:05:00Z",
  "items": [{
    "candidateId": "c_123", "name": "Asha Rao", "position": "Backend Engineer",
    "phoneMasked": "******4321",
    "derivedState": "SCHEDULED",
    "rounds": [{ "roundNumber": 1, "start": "...", "end": "...", "interviewerName": "R. Iyer", "status": "SCHEDULED" }],
    "firstRoundStart": "...",
    "openVisitId": null,
    "lastVerification": { "decision": "REJECTED", "reasonCode": "FACE_MISMATCH", "at": "..." },
    "thumbnailUrl": "https://signed...", "thumbnailPurged": false
  }]
}
```
Errors: `400 VALIDATION_ERROR` (`q` shorter than 2 characters, or an unknown `state`).

### 4.2 Verify context (T5.2)
`GET /api/security/candidates/{candidateId}/verify-context`

This returns everything the verify screen needs. Each call creates a `REGISTERED_FILES_VIEWED` audit entry.

```json
200 {
  "serverTime": "...",
  "candidate": { "id", "name", "position", "phoneMasked", "derivedState" },
  "roundsToday": [ { "roundNumber", "start", "end", "interviewerName", "status" } ],
  "registered": {
    "photo": { "url": "https://signed...", "purged": false },
    "idDocument": { "type": "AADHAAR", "url": "https://signed...", "mimeType": "image/jpeg", "purged": false }
  },
  "verificationsToday": [ { "id", "decision", "reasonCode", "reason", "guardName", "at" } ],
  "openVisit": null,
  "eligibility": { "canApprove": true, "canReject": true, "blockers": [], "warnings": ["PRIOR_REJECTION_TODAY"] }
}
```

- `blockers` can hold `NOT_SCHEDULED_TODAY`, `ALREADY_CHECKED_IN`, `REGISTERED_PHOTO_MISSING`, `REGISTERED_ID_MISSING` and `INTERVIEW_ALREADY_COMPLETE`. A non-empty list makes `canApprove` false. Rejecting is always allowed unless the candidate is `ALREADY_CHECKED_IN`.
- The registered ID can be a PDF. The client then shows a PDF preview or an "Open document" link rather than an image.

Errors: `404 CANDIDATE_NOT_FOUND`.

### 4.3 Submit a verification: approve or reject (T5.3, T5.4)
`POST /api/security/candidates/{candidateId}/verifications`

- Headers: `Idempotency-Key: <uuid>` (required).
- Body: `multipart/form-data`.

| Part | Required | Rules |
|---|---|---|
| `decision` | yes | `APPROVED` or `REJECTED` |
| `livePhoto` | yes | JPEG, PNG or WebP, at most 5 MB (the client downscales first, §5.4) |
| `idPhoto` | yes for APPROVED; for REJECTED, required unless `reasonCode = NO_ID_PRESENTED` | Same rules as `livePhoto` |
| `reasonCode` | yes if REJECTED | An enum value from §3 |
| `reason` | yes if `reasonCode = OTHER`; otherwise optional | Trimmed, 5–500 characters when present |
| `acknowledgePriorRejection` | yes if APPROVED and the candidate was REJECTED earlier today | `true` |

Server behaviour, in one transaction:

1. Load the candidate and lock it, then re-check eligibility as in 4.2.
2. Store the images privately through M0. The server strips EXIF and GPS metadata.
3. Insert the `Verification`.
4. If APPROVED, insert the `CampusVisit` with check-in time = now and `checkedInBy` = the guard, and link it.
5. Write the audit entries.
6. After commit, publish the events (§8).

```json
201 {
  "verification": { "id", "decision", "reasonCode", "reason", "at", "guardId" },
  "campusVisit": { "id", "checkInAt" } | null,
  "derivedState": "CHECKED_IN" | "REJECTED_AT_GATE"
}
```

If the same `Idempotency-Key` arrives again from the same guard, the server returns the original `201` body unchanged.

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | A part is missing or invalid, or a reason is missing or too long |
| 404 | `CANDIDATE_NOT_FOUND` | |
| 409 | `NOT_SCHEDULED_TODAY` | APPROVED, but the candidate has no non-cancelled round today |
| 409 | `ALREADY_CHECKED_IN` | An open visit exists (any decision) |
| 409 | `REGISTERED_FILES_MISSING` | APPROVED, but the registered photo or ID is missing or purged |
| 409 | `INTERVIEW_ALREADY_COMPLETE` | APPROVED, but all of today's rounds are done (§6.3) |
| 409 | `PRIOR_REJECTION_NOT_ACKNOWLEDGED` | APPROVED after a reject today, without the acknowledgement flag |
| 413 | `FILE_TOO_LARGE` | |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Also returned when the content doesn't match the declared type |

### 4.4 Campus lists (T5.5, T5.6)
`GET /api/security/visits?view=on-campus|done-still-on-campus`

- `on-campus` returns every `CampusVisit` with a null check-out time, sorted by check-in time from oldest to newest.
- `done-still-on-campus` returns the subset whose candidate's derived state is `INTERVIEW_COMPLETE` (with `completedAt` set). It sorts by `completedAt` from oldest to newest, so the longest-staying candidate comes first.

```json
200 {
  "serverTime": "...",
  "overstayThresholdMinutes": 15,
  "counts": { "onCampus": 12, "doneStillOnCampus": 3, "overstay": 1 },
  "items": [{
    "visitId", "candidateId", "name", "position", "thumbnailUrl", "thumbnailPurged",
    "checkInAt", "checkedInByName",
    "interviewComplete": true, "completedAt": "...",
    "minutesSinceCompletion": 22,
    "overstay": true,
    "overstayAlertSentAt": "..." | null,
    "currentOrNextRound": { "roundNumber", "start", "interviewerName", "status" } | null
  }]
}
```

- `overstay` is computed when the server answers: `interviewComplete && now − completedAt ≥ overstayThresholdMinutes`. It doesn't wait for M6's job, so the flag shows even if the job is late.
- `overstayAlertSentAt` only shows whether M6 has already raised the alert.

Errors: `400 VALIDATION_ERROR` (unknown `view`).

### 4.5 Check-out (T5.7)
`POST /api/security/visits/{visitId}/checkout`

```json
{ "confirmEarly": false, "note": null }
```

- If the candidate isn't `INTERVIEW_COMPLETE`, the request must carry `confirmEarly: true` and a `note` of 5–500 characters. The server then records `checkoutType = EARLY`; otherwise it records `NORMAL`.
- The server sets the check-out time to now and `checkedOutBy` to the guard.

```json
200 { "visitId", "checkOutAt", "checkoutType", "derivedState": "CHECKED_OUT" | "SCHEDULED" }
```

| Status | Code | When |
|---|---|---|
| 404 | `VISIT_NOT_FOUND` | |
| 409 | `ALREADY_CHECKED_OUT` | Returned together with the existing check-out time. The client treats it as success and refreshes |
| 409 | `EARLY_CHECKOUT_NOT_CONFIRMED` | The interview isn't complete and `confirmEarly` or `note` is missing |

### 4.6 Security alerts (rendered by M5, owned by M6)
M5 calls M6's alert feed and doesn't define its own. The working assumption for the contract is:

- `GET /api/alerts?audience=SECURITY&unacknowledged=true` returns `[{ id, type: "OVERSTAY", visitId, candidateName, minutesSinceCompletion, createdAt }]`.
- `POST /api/alerts/{id}/acknowledge` acknowledges one alert.

If M6 settles on different paths, M5 adapts.

## 5. Screens & UX

### 5.1 Navigation and shell (mobile-first)

```
┌──────────────────────────────────────┐
│ Security Desk        🔔3   ⟳  Guard ▾│  ← alert bell = unacknowledged M6 alerts
├──────────────────────────────────────┤
│ [!] Overstay: Asha Rao – 22 min since│  ← red alert banner (tap → done list)
│     interview done        [View] [✓] │
├──────────────────────────────────────┤
│            (active tab)              │
├──────────────────────────────────────┤
│  Today  │  On campus (12) │ Done (3●)│  ← bottom tab bar on phone;
└──────────────────────────────────────┘     side rail on tablet landscape
```

- On a phone (360 px wide or more), one column and a bottom tab bar. On a tablet (768 px or more), a side rail. In tablet landscape, the Verify screen uses a two-column layout.
- Touch targets are at least 44 × 44 px. Nothing depends on hover. Body text is at least 16 px. The layout meets WCAG AA contrast and stays usable outdoors in bright light.
- The **Done** tab badge turns red when any item is in overstay.

### 5.2 Today (search), T5.1

```
┌──────────────────────────────────────┐
│ 🔍 Name, email, last 4 of phone      │
│ [All][Expected][On campus][Done][Rej]│  ← state filter chips
├──────────────────────────────────────┤
│ (◯) Asha Rao        10:00 R1 · R.Iyer│
│     Backend Eng.     ● Expected  [Verify ›]
│ (◯) Vikram S.       10:30 R1 · M.Das │
│     QA               ⚠ Rejected 09:52 [Re-verify ›]
│ (◯) Neha K.          On campus 09:40 │
└──────────────────────────────────────┘
```

- Search runs 300 ms after typing stops. With an empty box, the screen lists all of today's candidates.
- Each row shows a thumbnail of the registered photo (or a "photo unavailable" placeholder), the name, position, first round time and interviewer, and a state pill.
- The row's action depends on state:
  - SCHEDULED: **Verify**
  - REJECTED_AT_GATE: **Re-verify**
  - CHECKED_IN: **View** (no verify; it links to the On campus row)
  - CHECKED_OUT or INTERVIEW_COMPLETE: **View**
- **Empty state:** "No scheduled candidate matches. If the candidate says they have an interview today, contact HR." This message covers the unscheduled and other-day cases in §6.2.

### 5.3 Verify, T5.2–T5.4

**Phone (portrait).** Rows are paired so that like is compared with like.

```
┌──────────────────────────────────────┐
│ ‹ Asha Rao · Backend Eng.            │
│ Today: R1 10:00 R.Iyer · R2 11:00 …  │
│ ⚠ Rejected today 09:52 (Face mismatch│  ← only if prior rejection
├──────────────────────────────────────┤
│ PHOTO                                 │
│ ┌──────────┐  ┌──────────┐            │
│ │Registered│  │  Live    │            │
│ │  (HR)    │  │ [📷 Take]│            │
│ └──────────┘  └──────────┘            │
│ ID — Aadhaar (as registered)          │
│ ┌──────────┐  ┌──────────┐            │
│ │Registered│  │  At gate │            │
│ │  ID (HR) │  │ [📷 Take]│            │
│ └──────────┘  └──────────┘            │
├──────────────────────────────────────┤
│ [ Reject ]            [ Approve ✓ ]  │  ← sticky bottom bar
└──────────────────────────────────────┘
```

**Tablet landscape.** The left column is "Registered by HR" (photo above, ID below) and the right column is "Captured at gate" (photo above, ID below). The rows line up horizontally, and the action bar sits underneath.

**Behaviour**

- Tapping any image opens it full screen with pinch-zoom. A **Compare** toggle shows the registered and captured images in a full-screen split view.
- The guard can **retake** an image as often as needed before submitting. Only the last capture is sent.
- **Approve** is enabled only when both captures exist and `eligibility.canApprove` is true. It opens a confirmation: "Approve Asha Rao and check in now?" If there was a rejection earlier today, the dialog also shows a checkbox: "I have reviewed the earlier rejection (Face mismatch, 09:52)".
- **Reject** opens a bottom sheet with:
  - the reason codes as radio buttons,
  - a text box (required for OTHER),
  - a note that HR will be notified,
  - a **Confirm reject** button.

  The captured photos go with the reject. If `NO_ID_PRESENTED` is chosen, the ID capture becomes optional.
- **Blocker banners** appear in place of the action bar, for example "Registered photo is no longer available. Ask HR to re-upload before check-in." Reject stays available.
- If the guard leaves the screen with unsent captures, a "Discard captured photos?" confirmation appears.
- **On success**, a toast appears ("Checked in at 10:02" or "Rejected, HR notified"). Captures are cleared from memory and the guard returns to Today, with the list refreshed.
- **On a network error,** the captures stay. The guard sees "Couldn't submit. Retry". Retrying reuses the same `Idempotency-Key`.

### 5.4 Camera capture component (T5.8)

1. **Primary: in-page camera.** The camera is requested only when the guard taps **Take**, never when the page loads.
   - Default camera: rear (environment) on a phone or tablet for the ID, front or rear (whichever the guard last used) for the live photo. A **switch camera** button is available.
   - Flow: viewfinder → shutter → review (**Retake** / **Use photo**).
   - The ID view shows a card-shaped guide overlay. The live photo view shows a face oval guide. Both guides are visual only and nothing analyses the image.
2. **Fallback 1: native capture input.** If the in-page camera API is missing or fails, the component uses a file input that accepts images and opens the camera, so the OS camera app handles capture.
3. **Fallback 2: plain upload.** An **Upload from device** link is always visible, for example when the camera is broken or a photo was taken on another device. It accepts JPEG, PNG, WebP or HEIC, and converts HEIC on the client where possible.
4. **Permission handling**

   | Situation | UX |
   |---|---|
   | Permission prompt pending | "Allow camera access to take the photo" hint |
   | Denied or blocked | A panel with browser-specific steps to re-enable (Chrome Android, Safari iOS), a **Try again** button, and the Fallback 1 and 2 buttons |
   | No camera device, or camera in use by another app | Message plus fallbacks |
   | Insecure context (not HTTPS) | The camera API is unavailable, so the component uses fallback 2 and logs a config warning (deployments must be HTTPS) |

5. **Processing on the client**
   - Fix orientation, downscale so the longest edge is at most 1600 px, and re-encode as JPEG at about 0.85 quality (target size 1 MB or less).
   - Images stay **in memory only**, never in local storage or IndexedDB, and are freed after submit, discard or navigating away.
   - The camera stream is stopped as soon as capture ends or the screen is left.

### 5.5 On campus now, T5.5

```
┌──────────────────────────────────────┐
│ On campus (12)        Updated 10:14 ⟳│
├──────────────────────────────────────┤
│ (◯) Asha Rao   In 09:40 (34 min)     │
│     R2 11:00 · M.Das   [Done ✓]      │
│                       [Check out]    │
│ (◯) Neha K.    In 09:55 (19 min)     │
│     R1 in progress     [Check out]   │
└──────────────────────────────────────┘
```

- Each row shows the time since check-in, the current or next round, and a **Done** tag if the interview is complete. Overstay rows also carry the red flag.
- **Check out** opens a confirmation:
  - Interview complete: "Check out Asha Rao?"
  - Not complete: a warning, "Interview not complete (R2 at 11:00 still scheduled)", with a required note and the label **Check out early**.

### 5.6 Interview done, still on campus, T5.6

```
┌──────────────────────────────────────┐
│ Done, still on campus (3)  10:14 ⟳   │
├──────────────────────────────────────┤
│▌(◯) Asha Rao  Done 09:52 · 22 min ⚑ OVERSTAY │ ← red row, left bar, flag
│▌    Alert sent 10:07       [Check out]│
│ (◯) Ravi P.   Done 10:05 ·  9 min    │ ← amber row
│                            [Check out]│
└──────────────────────────────────────┘
```

- The whole list has a highlighted style, with an amber tint.
- Rows at or past the threshold turn red and show **⚑ OVERSTAY**. They also show "Alert sent HH:MM" once `overstayAlertSentAt` is set.
- The minutes since completion tick up every 30 s on the client, using `serverTime` to correct for the device clock (§5.7). A row turns red as soon as it crosses the threshold, even between server refreshes.
- Sort order: overstays first, then the longest time since completion.

### 5.7 List refresh strategy

| Mechanism | Detail |
|---|---|
| Polling | While the Today, On campus or Done tab is visible, refetch the active list every **30 s**. Also refetch the counts and alert feed every 30 s for the tab badges and the bell |
| Visibility | Pause polling when the page is hidden. Fetch immediately when it becomes visible again or the network reconnects |
| After an action | Refetch at once after approve, reject or check-out. Remove a checked-out row straight away and roll back if the request fails |
| Manual | A ⟳ button and pull-to-refresh, plus an "Updated HH:MM" stamp. If the last successful fetch is more than 2 minutes old, show an amber "Offline, data may be stale" banner |
| Clock | Elapsed times use `serverTime − device time` as a skew correction |
| Push | Not required. If the stack later adds push (SSE or WebSocket), it replaces polling without changing the API |

## 6. Business rules

### 6.1 Re-verification after a reject
- A rejection doesn't lock the candidate. The guard can verify again on the same day, for example when the candidate comes back with the correct ID. Each attempt adds a new `Verification` row, and earlier rows are never edited.
- Approving after a same-day reject requires `acknowledgePriorRejection = true`. The UI shows the earlier rejection's reason, time and guard, and the audit metadata records the acknowledgement.
- The derived state is `REJECTED_AT_GATE` while the latest verification today is REJECTED and there is no open visit. A later APPROVED verification moves it to `CHECKED_IN`.
- Each reject emits its own HR notification event. M6 may group them.

### 6.2 Unscheduled or other-day candidates
- Only candidates with a non-cancelled round **today** (campus-local date) appear in the search, and only they can be approved (`NOT_SCHEDULED_TODAY`). Candidates booked for another day, or with only cancelled rounds, are directed to HR.
- If HR books a same-day round, the candidate appears at the next refresh and can then be verified. M5 has no override for walk-ins (see Open questions).
- A guard *can* record a reject with reason `NOT_SCHEDULED`, but only for a candidate who has a record and appears in today's search. Someone with no record at all is a matter for normal visitor handling, outside this tool.

### 6.3 Approval timing and state checks
- The guard can approve at any time on the scheduled day. There is no early or late window, because the guard and HR coordinate verbally (see Assumptions).
- The guard can't approve while a visit is still open (`ALREADY_CHECKED_IN`).
- The guard can't approve once every one of today's rounds is in a final state and the candidate is already INTERVIEW_COMPLETE (`INTERVIEW_ALREADY_COMPLETE`). This stops a stray re-entry after the interview.
- A candidate whose round was marked **NO_SHOW** but who then arrives can still be approved if another round today is SCHEDULED. Otherwise HR must reschedule.

### 6.4 Check-out
- The guard can check a candidate out at any time while the visit is open.
- If the interview **isn't complete** (rounds still SCHEDULED), the check-out is `EARLY` and needs a note. The rounds stay as they are, and M5 doesn't change them; the interviewer or HR handles them (no-show or reschedule).
- After an EARLY check-out, the derived state goes back to `SCHEDULED` (M0 rule; see Assumptions). Re-entering the same day needs a **new verification with fresh photos**, which creates a new `CampusVisit`.
- Check-out on a closed visit is idempotent (`409 ALREADY_CHECKED_OUT` with the existing check-out time). The client treats it as success.
- Check-out is final. M5 has no undo. A mistaken check-out is fixed by verifying again, and the audit trail shows both actions.

### 6.5 Purged or missing files
- **Registered files purged or never uploaded:** the verify screen shows a "Registered photo/ID unavailable" placeholder, and approval is blocked (`REGISTERED_FILES_MISSING`). The guard asks HR to re-upload (M3), then refreshes. Reject is still allowed.
  - Normally this can't happen for today's candidates, because the purge counts from the *last* round. It can happen when a candidate is re-booked more than 15 days after an earlier process.
- **Gate images purged:** in lists and history (for example, an earlier verification), the image shows a "File removed under the retention policy" placeholder with the purge date. The text record (decision, reason, guard, time) is always shown.
- A signed URL that has expired (403 from storage) triggers one quiet re-fetch of the verify context. After that, the screen shows "Image link expired, tap to reload".

### 6.6 Overstay display
- **Flag:** `interviewComplete && (now − completedAt) ≥ Settings.overstayThresholdMinutes` (default 15). The server computes it, and the client recalculates it between polls.
- **Alerts:**
  - M6 raises **one** alert per visit (`overstayAlertSentAt`). M5 shows unacknowledged alerts as the bell count and the top banner.
  - Acknowledging an alert only dismisses it. The row keeps its OVERSTAY flag until check-out.
  - Checking out the visit clears both the flag and the alert, and M6 then treats the alert as resolved.
- An open visit with no completion timestamp never shows as overstay, however long it has been open. Long visits without completion are shown only as time since check-in (see Open questions).

### 6.7 Concurrency
- Verification and check-out lock the candidate or visit. If two guards act at the same moment, exactly one succeeds. The other gets `409 ALREADY_CHECKED_IN` or `ALREADY_CHECKED_OUT` and the client refreshes.

## 7. Permissions

| Action or endpoint | SECURITY | HR | INTERVIEWER | ADMIN |
|---|---|---|---|---|
| Security desk screens | ✅ | ❌ | ❌ | ❌ |
| `GET /api/security/candidates/today`, `verify-context` | ✅ | ❌ | ❌ | ❌ |
| `POST …/verifications` | ✅ | ❌ | ❌ | ❌ |
| `GET /api/security/visits`, `POST …/checkout` | ✅ | ❌ | ❌ | ❌ |
| View gate rejection photos | ✅ (today, in verify context) | ✅ via M7 or M0 signed URLs | ❌ | ❌ |

- This follows V4: each role is denied the other roles' screens and APIs. HR sees rejections through M7's dashboard, not through `/api/security`.
- Signed URLs are issued only after the role check passes. They aren't cached by the client or any CDN (`Cache-Control: no-store`).
- The responses mask the phone number. M5 never returns email addresses or ID numbers beyond what the image itself shows.
- A deactivated `User` (M1) loses access straight away, through session invalidation owned by M1.

## 8. Events & audit events emitted

**Domain events** are published after commit through the M0 outbox (at-least-once delivery; consumers dedupe on `eventId`).

| Event | When | Payload | Consumers |
|---|---|---|---|
| `gate.rejected` | A REJECTED verification is saved | `eventId, verificationId, candidateId, candidateName, position, reasonCode, reason, guardId, guardName, occurredAt, roundsToday[{roundNumber,start,interviewerId}]` (no image bytes; recipients open the photos through an authenticated link) | M6 T6.4 (HR email), M7 T7.1 |
| `gate.checked_in` | APPROVED, visit opened | `eventId, visitId, verificationId, candidateId, guardId, checkInAt` | M6 (overstay job may use it), M7 |
| `visit.checked_out` | Check-out | `eventId, visitId, candidateId, guardId, checkOutAt, checkoutType` | M6 (resolve any overstay alert), M7 |

**Audit entries** go through the M0 audit service, with actor = the guard, plus a timestamp:

| Action | Entity | Metadata |
|---|---|---|
| `VERIFICATION_APPROVED` | Verification | candidateId, visitId, priorRejectionAcknowledged |
| `VERIFICATION_REJECTED` | Verification | candidateId, reasonCode, reason |
| `CHECK_IN` | CampusVisit | candidateId, verificationId |
| `CHECK_OUT` | CampusVisit | candidateId, checkoutType, note (if EARLY) |
| `REGISTERED_FILES_VIEWED` | Candidate | which files were viewed (photo, ID), for DPDP access tracking |
| `OVERSTAY_ALERT_ACKNOWLEDGED` | Alert (M6) | visitId (if M6 doesn't audit it itself) |

Audit metadata never contains images or signed URLs.

## 9. Edge cases

| # | Case | Behaviour |
|---|---|---|
| E1 | The candidate shares a name with another person today | Rows show the thumbnail, position and round time. Search by the last 4 digits of the phone narrows it down |
| E2 | The guard double-taps Approve or the network retries | The `Idempotency-Key` returns the same 201, so there's one Verification and one visit |
| E3 | Two guards on two devices approve together | One 201 and one `409 ALREADY_CHECKED_IN` |
| E4 | HR cancels today's only round while the guard is on the verify screen | Submitting APPROVED returns `409 NOT_SCHEDULED_TODAY` and the screen shows a blocker |
| E5 | HR cancels the rounds after check-in | The visit stays open. The row shows "No active rounds" and the guard checks the candidate out early with a note |
| E6 | The candidate checks in after midnight for a round late the night before | Not supported, because "today" is the campus-local date (single campus, daytime interviews assumed) |
| E7 | A visit is still open at the end of the day (the guard forgot to check out) | It stays on "On campus" until checked out, showing the check-in date ("In yesterday 16:40"). There's no automatic check-out |
| E8 | The registered ID is a PDF | Shown inline or with an "Open document" link. The gate capture is always an image |
| E9 | The camera permission was denied earlier | The panel explains how to re-enable it, with fallbacks (§5.4) |
| E10 | A huge or unsupported file is uploaded | The client downscales or blocks it. The server returns 413 or 415 |
| E11 | The phone goes offline mid-submit | The captures stay in memory and the guard retries with the same key. Without connectivity the guard can't act at all; there is no offline queue |
| E12 | The interview is completed while the candidate is shown in On campus | It appears in the Done list at the next poll (30 s or less) |
| E13 | A round is marked COMPLETED and then reverted by M4, if M4 allows that | `completedAt` is cleared and the row leaves the Done list at the next poll, along with its overstay flag |
| E14 | The settings threshold changes while a visit is open | The next poll uses the new threshold, and the flags are recalculated |
| E15 | Reject with `NO_ID_PRESENTED` | Only the live photo is required |
| E16 | A device clock that is hours off | Elapsed times use the `serverTime` skew correction |

## 10. Acceptance criteria

1. **AC1 (T5.1):** With candidates A (round today), B (round tomorrow) and C (today's round cancelled), the search returns only A. Search by the last 4 digits of the phone, by part of the name and by email each find A.
2. **AC2 (T5.2):** The verify screen shows HR's registered photo and ID next to the captured live photo and ID, in paired rows on a 360 px wide viewport and in two columns on a 1024 px landscape viewport.
3. **AC3 (T5.2):** The image URLs in the verify context are signed and stop working after 5 minutes. Requesting the raw storage path without a signature fails.
4. **AC4 (T5.3):** Approving with both images creates one APPROVED `Verification` and one `CampusVisit` with a check-in time. The derived state becomes `CHECKED_IN`, and the candidate appears in "On campus now". The audit entries `VERIFICATION_APPROVED` and `CHECK_IN` exist.
5. **AC5 (T5.3):** Approving without `idPhoto`, or for a candidate with an open visit, returns 400 or 409 respectively, and no rows are created.
6. **AC6 (T5.3):** Resending the same approve request with the same `Idempotency-Key` returns the same response, and the database still has exactly one Verification and one visit.
7. **AC7 (T5.4):** Rejecting with reason `OTHER` and no text returns 400.
8. **AC8 (T5.4):** Rejecting with `FACE_MISMATCH` stores a REJECTED Verification with both photos, sets the derived state to `REJECTED_AT_GATE`, and emits exactly one `gate.rejected` event. No CampusVisit is created.
9. **AC9 (§6.1):** After a reject, approving without `acknowledgePriorRejection` returns `409 PRIOR_REJECTION_NOT_ACKNOWLEDGED`. With the flag it succeeds, and the audit metadata shows the acknowledgement.
10. **AC10 (§6.5):** For a candidate whose registered photo is purged, `canApprove` is false with the blocker `REGISTERED_PHOTO_MISSING`, approving returns 409, and rejecting succeeds.
11. **AC11 (T5.5):** "On campus now" lists exactly the visits with a null check-out time, including those whose interview is complete (tagged Done).
12. **AC12 (T5.6):**
    - When the last round is completed, the candidate appears in "Interview done, still on campus" within 30 s.
    - At 14 minutes since completion the row isn't flagged. At 15 minutes or more it shows OVERSTAY without a page reload.
    - Once M6 sets `overstayAlertSentAt`, the row shows "Alert sent".
13. **AC13 (T5.7):** Checking out a complete candidate sets the check-out time and `NORMAL`, and removes the candidate from both lists. The audit entry `CHECK_OUT` exists.
14. **AC14 (T5.7):** Checking out an incomplete candidate without `confirmEarly` and a note returns 409. With them it records `EARLY`. A second check-out returns `409 ALREADY_CHECKED_OUT`.
15. **AC15 (T5.8):**
    - On Chrome Android and Safari iOS over HTTPS, tapping Take asks for the camera and shows a viewfinder. The rear camera is the default for the ID.
    - After a denial, the fallback panel appears, and the upload path completes a verification.
    - No camera stream is active after the guard leaves the verify screen.
16. **AC16 (T5.8):** Every primary action can be reached and tapped on a 360 × 640 viewport without horizontal scrolling, and touch targets are at least 44 px.
17. **AC17 (permissions):** HR, Interviewer and Admin get 403 on every `/api/security/*` endpoint and can't open the security desk routes.
18. **AC18 (privacy):** Uploaded gate images are stored without EXIF or GPS data, and no image data stays in browser storage after a submit.

## 11. Task mapping

| Task | Spec sections |
|---|---|
| T5.1 Search today's scheduled candidates | §4.1, §5.2, §6.2, AC1 |
| T5.2 Verify screen, side by side | §4.2, §5.3, §5.4, §6.5, AC2, AC3, AC10 |
| T5.3 Approve → Verification APPROVED + CampusVisit check-in | §3, §4.3, §6.1, §6.3, §6.7, AC4–AC6, AC9 |
| T5.4 Reject → REJECTED with reason and photos, HR notified | §3, §4.3, §8, AC7, AC8 |
| T5.5 On campus now list | §4.4, §5.5, §5.7, AC11 |
| T5.6 Interview done, still on campus list | §4.4, §4.6, §5.6, §6.6, AC12 |
| T5.7 Check-out action | §4.5, §6.4, AC13, AC14 |
| T5.8 Responsive layout and camera permissions | §5.1, §5.4, §5.7, AC15, AC16, AC18 |

## 12. Assumptions

1. **Campus timezone.** "Today" is the campus-local calendar date, taken from a single campus timezone setting (M1 Settings, or a deployment config if M1 doesn't add one).
2. **Approval window.** There is none: any time on the scheduled day is accepted.
3. **Guard-only access.** Only SECURITY users use the desk. Admin doesn't get guard powers (this follows V4). Guards share no device logins; each guard has their own account.
4. **Photo requirements.** A live photo and an ID photo are both required to approve. A reject requires the live photo, and also the ID photo unless no ID was presented. The plan says photos are logged with rejects.
5. **Reason codes.** Rejections use a fixed reason-code enum plus free text. The plan only says "reason", and the codes make M7 reporting and the HR email clearer.
6. **One open visit per candidate.** Check-in happens only through approval, with no check-in without verification. Re-entry after any check-out needs a fresh verification.
7. **Early check-out state.** After an EARLY check-out, M0's derived state returns to `SCHEDULED` if rounds remain. If M0 defines it as `CHECKED_OUT`, re-entry still works, because eligibility looks at rounds, not the state label.
8. **Polling.** Polling every 30 s is enough for a single gate. Push is optional.
9. **Signed URL lifetime.** Signed URLs last 5 minutes. M0 may change this value.
10. **Image limits.** Images are capped at 5 MB on the server, and the client downscales to 1600 px. HEIC is converted on the client where possible.
11. **Overstay flag source.** The overstay flag is computed live by M5's API from Settings, independently of when M6's job runs. M6 alone owns *alerting*.
12. **Alert feed contract.** The alert feed contract (§4.6) is a placeholder until the M6 spec fixes it.
13. **Volume.** Volume is at most a few hundred candidates a day, so the lists aren't paged.
14. **HTTPS.** Deployments are HTTPS, which the camera API requires.

## 13. Open questions

1. **Walk-ins and HR override.** Should security be able to check in a candidate who isn't scheduled today, with an HR approval in the app? The current design says no: HR books a same-day round first.
2. **Purged registered files.** If the registered photo or ID is unavailable, should a supervisor be able to approve on an ID-only check, or is HR re-upload always required? The current design requires HR re-upload.
3. **Re-verification after a reject.** Should it need HR sign-off, or a cap such as at most 2 attempts a day? The current design leaves it unlimited with an acknowledgement.
4. **Long visits without completion.** Should an open visit with no completion (for example, more than X hours after check-in, or past the end of the day) also be flagged? The plan only defines overstay after completion.
5. **Who gets the rejection email.** Should the gate-rejection notification go to all HR users or only the HR user who created the candidate? M6 decides this, but M5 can add `createdByHrId` to the payload.
6. **Overstay alert channel.** In-app only, or email or SMS as well (O3, T6.6)? This affects whether M5's banner is the only alert channel.
7. **Rejection photos for HR.** Should HR see the gate photos from a rejection in the email (as an authenticated link) or only in the M7 dashboard?
