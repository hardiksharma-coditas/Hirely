# M3 — Candidates and scheduling (HR)

Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` · Tasks: T3.1–T3.7 in [`../tasks.md`](../tasks.md) · Delivery phase 2

---

## 1. Purpose & scope

HR enters candidates by hand and books their interview rounds into free slots that interviewers or HR have created.

**In scope**
- Create and edit candidates: name, email, phone, position, registered photo, ID document type and file.
- Show the DPDP consent text and record consent whenever a photo or ID document is collected.
- Book a round into a `FREE` slot. Reschedule a round (the old slot is freed and the new one booked). Cancel a round (the slot is freed).
- Emit booking, reschedule and cancel events for M6 to email the candidate and interviewer.
- Candidate list and candidate detail screens that show the derived candidate status.

**Out of scope (owned elsewhere)**
| Concern | Owner |
|---|---|
| Schema, migrations, derived-state function, private file storage and signed URLs, encryption, audit service | M0 |
| Login, sessions, role checks | M1 |
| Slot create, edit and cancel, plus the rules for a slot that is already BOOKED (T2.4) | M2 |
| Marking a round complete or no-show, and the completion logic | M4 |
| Gate verification, check-in and check-out | M5 |
| Email templates and sending, `.ics` files, retention purge | M6 |
| HR dashboard | M7 |

## 2. Dependencies

| Dependency | What M3 uses |
|---|---|
| M0 data model | `Candidate`, `Slot`, `InterviewRound`, `User`, `Verification`, `CampusVisit` (the last two read-only) |
| M0 file storage | `storeFile(kind, bytes) → fileRef`, `deleteFile(fileRef)`, `signedUrl(fileRef, ttl)`, with private storage and per-role checks |
| M0 audit service | `audit(actor, action, entity, entityId, metadata)` |
| M0 derived state | `deriveCandidateState(candidateId)` returns `SCHEDULED / CHECKED_IN / INTERVIEW_COMPLETE / CHECKED_OUT / REJECTED_AT_GATE`. It is also used to filter the list |
| M0/M4 completion | `markCandidateComplete(candidateId, completedAt)`. M3 calls it in one cancel edge case (rule B9) |
| M1 | The authenticated user and role, plus route and API guards |
| M2 | Reads slots (`FREE`, future, active interviewer). Slot status changes happen inside M3's booking transaction, using the same table. M2's cascade for BOOKED slots (T2.4) **must call M3's internal `cancelRound` / `rescheduleRound` service** so that the events and audit stay consistent |
| M6 | Consumes the events in section 8 |

## 3. Data additions

M3 uses the core model names unchanged. It asks M0 to add the following columns and one entity to the schema (T0.3).

**Candidate (extra columns)**
| Field | Type | Notes |
|---|---|---|
| `idDocumentType` | enum `AADHAAR`, `PAN`, `PASSPORT`, `DRIVING_LICENCE`, `VOTER_ID`, `OTHER` | Already in the plan as "ID document type". The enum values are an M3 decision |
| `idDocumentTypeOther` | string ≤ 50, nullable | Required when the type is `OTHER` |
| `photoFileRef`, `idDocumentFileRef` | M0 file reference, nullable | Become null when M6's purge runs or after a replacement |
| `filesPurgedAt` | timestamp, nullable | Set by M6. M3 uses it for display and for the booking check |
| `createdBy`, `createdAt`, `updatedAt`, `version` | | `version` is used for optimistic locking |

**ConsentRecord (new entity, one row per file collection)**
| Field | Notes |
|---|---|
| `id`, `candidateId` | |
| `consentTextVersion` | For example `v1`. The text itself lives in versioned config, see section 5.3 |
| `scope` | `PHOTO_AND_ID`, `PHOTO`, or `ID_DOCUMENT` |
| `method` | `WRITTEN`, `EMAIL`, or `VERBAL`: how the candidate gave consent, as attested by HR |
| `recordedBy` (HR user), `recordedAt` | |
| `note` | Optional, ≤ 500 characters. For example "consent email dated 12 Dec" |

This is text only, so the retention purge keeps it (as with the audit log).

**InterviewRound (extra columns)**
| Field | Notes |
|---|---|
| `bookedBy`, `bookedAt` | |
| `cancelledBy`, `cancelledAt`, `cancelReason` (≤ 500 characters) | Set on cancel |
| `rescheduleCount` | Incremented on each reschedule. The full history is in the audit log |

## 4. API endpoints

All endpoints need an authenticated **HR** user (see section 7 for ADMIN). Request and response bodies are JSON unless marked multipart. Timestamps are ISO-8601 with an offset and are stored in UTC.

Common errors: `401 UNAUTHENTICATED`, `403 FORBIDDEN`, `404 NOT_FOUND`, `400 VALIDATION_ERROR` (with a `fields[]` list), `409 VERSION_CONFLICT` (the record changed since it was loaded, detected through `version` / `If-Match`).

### 4.1 Candidates
| Method & path | Request | Response | Specific errors |
|---|---|---|---|
| `POST /api/candidates` | **multipart**. Fields: `name`, `email`, `phone`, `position`, `idDocumentType`, `idDocumentTypeOther?`, `consent` (JSON: `{accepted: true, consentTextVersion, method, note?}`), `confirmDuplicate?` (bool). Files: `photo`, `idDocument` | `201` candidate detail (section 4.3 shape) | `422 CONSENT_REQUIRED`, `422 CONSENT_VERSION_STALE`, `413 FILE_TOO_LARGE`, `415 UNSUPPORTED_FILE_TYPE`, `409 POSSIBLE_DUPLICATE` (returns the matching candidate ids) |
| `GET /api/candidates` | Query: `q` (name, email or phone), `status` (derived, repeatable), `position`, `roundDateFrom`, `roundDateTo`, `page`, `pageSize` (≤ 100), `sort` (`nextRound`, `name`, `createdAt`) | `200 {items: [{id, name, email, phone, position, status, nextRound: {roundNumber, start, interviewerName} \| null, roundsCompleted, roundsActive, hasGateRejection}], page, pageSize, total}` | |
| `GET /api/candidates/{id}` | | `200` detail: profile fields, `idDocumentType`, `status`, `files: {photo: {present, purgedAt}, idDocument: {...}}`, `consents[]`, `rounds[]` (all statuses, including the slot and interviewer), `verifications[]` (summary: decision, reason, timestamp, guard name), `campusVisit` (check-in and check-out times), `version` | |
| `PATCH /api/candidates/{id}` | JSON with any of `name`, `email`, `phone`, `position`, `idDocumentType`, `idDocumentTypeOther`, plus `version` | `200` detail | `409 POSSIBLE_DUPLICATE`. Changing `idDocumentType` on its own does not need consent |
| `PUT /api/candidates/{id}/photo` | **multipart**: `photo`, `consent`, `version` | `200` detail | `409 CANDIDATE_ON_CAMPUS`, plus the file and consent errors above |
| `PUT /api/candidates/{id}/id-document` | **multipart**: `idDocument`, `idDocumentType`, `idDocumentTypeOther?`, `consent`, `version` | `200` detail | Same as the photo endpoint |
| `GET /api/candidates/{id}/files/{photo\|id-document}/url` | | `200 {url, expiresAt}`. The signed URL comes from M0, with a TTL of about 5 minutes | `404 FILE_NOT_PRESENT` (missing or purged) |
| `GET /api/consent-text/current` | | `200 {version, text}` | |

There is no delete endpoint for candidates. See open question Q5.

### 4.2 Rounds
| Method & path | Request | Response | Specific errors |
|---|---|---|---|
| `GET /api/slots/bookable` (read-only helper over M2 data) | `from`, `to`, `interviewerId?`, `candidateId?` (filters out slots that break the order or overlap rules for this candidate) | `200 [{slotId, interviewer: {id, name}, start, end}]` | |
| `POST /api/candidates/{id}/rounds` | `{slotId}`. Optional header `Idempotency-Key` | `201` round `{id, roundNumber, status: SCHEDULED, slot, interviewer}` | `409 SLOT_NOT_AVAILABLE`, `409 SLOT_IN_PAST`, `409 INTERVIEWER_INACTIVE`, `409 CANDIDATE_TIME_CONFLICT`, `409 ROUND_ORDER_CONFLICT`, `409 CANDIDATE_FILES_MISSING`, `409 CANDIDATE_REJECTED` |
| `POST /api/rounds/{roundId}/reschedule` | `{newSlotId, reason?}` | `200` round (same id and round number, new slot) | All of the booking errors for the new slot, plus `409 ROUND_NOT_MODIFIABLE` and `409 SAME_SLOT` |
| `POST /api/rounds/{roundId}/cancel` | `{reason}` (required, 3 to 500 characters) | `200` round with `status: CANCELLED` | `409 ROUND_NOT_MODIFIABLE` |

## 5. Screens & UX

### 5.1 Candidate list (HR, T3.7)
- A search box (name, email or phone) and filters: derived status (multi-select), position, and the date range of the next round.
- Columns: Name · Position · Status badge · Next round (number, date and time, interviewer) · Rounds (`completed / active`) · a gate-rejection icon.
- Status badge colours: SCHEDULED is neutral, CHECKED_IN is blue, INTERVIEW_COMPLETE is amber, CHECKED_OUT is grey, REJECTED_AT_GATE is red. Candidates with no active rounds show "Not scheduled" (assumption A6).
- Paginated. The default sort is next round ascending. A "New candidate" button sits at the top.

### 5.2 Create / edit candidate form (T3.1)
- Fields: name, email, phone, position, ID type (a dropdown, plus a free-text box when the type is `OTHER`), photo (upload or camera capture where the browser allows it), and ID document (upload).
- Each file shows a preview after it is chosen (an image thumbnail, or the PDF's first page or file name) and a client-side size/type check.
- On edit, the existing files show as thumbnails loaded through signed URLs, with "Replace" buttons. Each replacement opens the consent panel again.
- If the files were purged, a banner reads: "Photo and ID were deleted on {date} under the retention policy. Upload new ones before booking."

### 5.3 Consent text placement (T3.2)
- The consent panel appears **directly above the photo and ID upload controls**, inside the same form section. The upload controls and the **Save** button stay disabled until consent has been given.
- The panel shows the full current consent text (versioned), a required checkbox, a "How was consent obtained?" selector (Written / Email / Verbal) and an optional note.
- Checkbox label: *"I confirm the candidate has read this notice and consents to the collection and processing of their photo and identity document for these purposes."*
- Draft consent text, version v1 (this needs legal review, see Q1):
  > **Notice under the Digital Personal Data Protection Act, 2023.** {Organisation} collects your photograph and a copy of your identity document ({ID type}) only to verify your identity at our campus gate on your interview day(s) and to keep our campus secure. Only authorised HR, interviewers and security staff can access them. They are stored securely and **automatically deleted 15 days after your last interview round**. A text record of the verification is kept for audit. You may withdraw consent or ask for deletion by contacting {grievance contact}. If you withdraw before your interview, we may not be able to admit you to campus.
- The `{…}` placeholders are filled from settings. The retention period shown is read from the retention-days setting (M1, T1.4).

### 5.4 Candidate detail (T3.7)
- **Header**: name, position, status badge, contact details, "Edit".
- **Identity**: photo and ID thumbnails (opened through signed URLs on click), ID type, and the consent history table (version, scope, method, recorded by, when).
- **Rounds**: a table with #, date and time, interviewer, status, result, and actions. Actions are **Reschedule** and **Cancel**, shown only when the round is `SCHEDULED`. **Book round** opens the slot picker.
- **Slot picker** (a modal): filter by date range and interviewer. It lists only bookable slots (`/api/slots/bookable?candidateId=`). The confirm step shows "Round N with {interviewer} on {date time}. The candidate and the interviewer will be emailed."
- **Reschedule**: the same picker with the current slot shown. Confirmation reads "Old slot will be freed".
- **Cancel**: a dialog with a required reason. If the candidate is checked in, a warning reads "Candidate is currently on campus".
- **Gate & campus**: a read-only summary of verifications and the campus visit.

## 6. Business rules & validation

### 6.1 Candidate fields
| Field | Rule |
|---|---|
| name | Required, 2 to 100 characters, trimmed |
| email | Required, valid format, ≤ 254 characters, stored lower-case |
| phone | Required, E.164 after normalisation (the default country code is +91, see A3) |
| position | Required, ≤ 100 characters, free text |
| idDocumentType | Required, one of the enum values. `idDocumentTypeOther` is required when the type is `OTHER` |
| Duplicate check | The same email **or** phone as an existing candidate returns `409 POSSIBLE_DUPLICATE`. Resubmitting with `confirmDuplicate=true` proceeds, and this is audited |

### 6.2 Files
| File | Allowed types (checked by magic bytes, not extension) | Max size | Other rules |
|---|---|---|---|
| Photo | JPEG, PNG, WEBP | 5 MB | At least 200×200 px. EXIF metadata (including GPS) is stripped on upload. Exactly one photo |
| ID document | JPEG, PNG, WEBP, PDF | 10 MB | One file. A PDF may hold several pages, for example front and back. Password-protected PDFs are rejected |

- Both files are required at creation (A1). They are stored through M0 private storage and encrypted at rest. The API never returns a raw or public URL.
- On replacement, the old file is deleted from storage **after** the new one is stored and the transaction commits.
- Replacing the photo or ID is **blocked while the candidate is CHECKED_IN** (`409 CANDIDATE_ON_CAMPUS`), so the reference the guard compared against stays stable.

### 6.3 Consent
- C1. Every request that uploads a photo or ID must include `consent.accepted = true` and the **current** `consentTextVersion`. Otherwise the server returns `422 CONSENT_REQUIRED` or `CONSENT_VERSION_STALE`.
- C2. The server creates one `ConsentRecord` per such request, in the same transaction as the file save. If the save fails, no consent row is written, and the reverse also holds.

### 6.4 Booking (T3.3)
- B1. **The slot is FREE**: the slot must be `FREE`, start in the future, and belong to an active interviewer.
- B2. **One active round per slot.** The slot moves `FREE → BOOKED` with a conditional update (`WHERE status = 'FREE'`). If no row is updated, the server returns `409 SLOT_NOT_AVAILABLE`. A database constraint adds a second guard: at most one round per slot with status ≠ `CANCELLED`.
- B3. **No double-booking a candidate.** The new slot's time range must not overlap any of the candidate's `SCHEDULED` rounds (`409 CANDIDATE_TIME_CONFLICT`).
- B4. **Round numbering.** `roundNumber = 1 + max(roundNumber)` over the candidate's rounds with status ≠ `CANCELLED`, or 1 if there are none. Numbers are never renumbered. Cancelling a middle round leaves a gap. Cancelling the highest-numbered round lets its number be reused.
- B5. **Order.** A new round's slot must start at or after the **end** of the candidate's latest non-cancelled round (`409 ROUND_ORDER_CONFLICT`). This keeps round N chronologically after round N−1.
- B6. **Candidate eligibility.** The candidate must have both files present (not purged) (`409 CANDIDATE_FILES_MISSING`). There must be no round with result `FAIL` (`409 CANDIDATE_REJECTED`). A `HOLD` result does not block further rounds. A candidate with `REJECTED_AT_GATE` may be booked again for a **later day** (see Q3).
- B7. The insert of the round (`SCHEDULED`), the slot update to `BOOKED`, the audit entry and the event outbox row all happen in **one transaction**. The event is published only after commit.

### 6.5 Reschedule (T3.4)
- R1. Only rounds with status `SCHEDULED` can be rescheduled. `COMPLETED`, `NO_SHOW` and `CANCELLED` rounds are immutable (`409 ROUND_NOT_MODIFIABLE`). A round can be rescheduled even after its start time has passed (for example, the interviewer is late), as long as M4 has not yet marked it.
- R2. The new slot must satisfy B1–B3 (ignoring the round being moved). For B5, it must fall after the previous non-cancelled round ends and before the next non-cancelled round starts.
- R3. In one transaction: the old slot goes `BOOKED → FREE`, the new slot goes `FREE → BOOKED` (conditionally), the round keeps its id and round number, `rescheduleCount` is incremented, and the audit and outbox rows are written. If anything fails, the whole change rolls back and the old slot stays booked.
- R4. If the old slot's start time has already passed, it is set to `FREE` anyway. M2's bookable query excludes past slots.

### 6.6 Cancel (T3.5)
- X1. Only `SCHEDULED` rounds can be cancelled. A reason is required. The round becomes `CANCELLED` and its slot goes `BOOKED → FREE` (or stays as it is if M2 has already cancelled the slot, as in a T2.4 cascade).
- X2. Cancelled rounds stay visible in the detail screen and are excluded from round numbering and the order checks.

### 6.7 Changes after check-in
- B8. If the candidate is CHECKED_IN, booking, rescheduling and cancelling rounds are all allowed. The UI shows a warning, and the event carries `candidateOnCampus: true`.
- B9. If a cancel leaves a **checked-in** candidate with **no `SCHEDULED` rounds**, M3 calls `markCandidateComplete(candidateId, now)` in the same transaction. The candidate then becomes `INTERVIEW_COMPLETE`, and M6's overstay timer starts from the cancel time. Otherwise the candidate would sit on campus with no alert.
- B10. Once the candidate has been CHECKED_OUT, new rounds may be booked only on a later calendar day. Same-day re-entry is not supported (A7).

## 7. Permissions

| Action | ADMIN | HR | INTERVIEWER | SECURITY |
|---|---|---|---|---|
| Candidate list and detail (M3 screens and APIs) | Read-only, without file URLs (Q4) | ✔ | ✘ (M4 provides its own read-only view) | ✘ (M5 provides its own view) |
| Create or edit a candidate, upload files, record consent | ✘ | ✔ | ✘ | ✘ |
| Signed URLs for the photo or ID via M3 endpoints | ✘ | ✔ | ✘ | ✘ |
| Book, reschedule or cancel a round | ✘ | ✔ | ✘ | ✘ |

Every check is enforced on the server (M1 guard), and the UI also hides the controls. A forbidden request returns `403` and does not reveal whether the resource exists for other roles.

## 8. Events emitted & audit events

### 8.1 Domain events (consumed by M6)
Events are delivered through a transactional outbox, at least once. Each carries a unique `eventId` so that M6 can de-duplicate.

**Envelope and payload are defined in 06 §4 (authoritative; snake_case, `event_id` for dedupe).** The fields below are extra context M3 adds to the payload. **Common fields**: `{eventId, type, occurredAt, actor: {id, name, role}, candidate: {id, name, email, phone, position}, round: {id, roundNumber, status}, interviewer: {id, name, email}, candidateOnCampus: bool}`

| Event `type` | Extra payload | Trigger |
|---|---|---|
| `round.booked` | `slot: {id, start, end}` | Successful booking |
| `round.rescheduled` | `oldSlot: {id, start, end}`, `newSlot: {id, start, end}`, `oldInterviewer` (if it changed), `reason?` | Successful reschedule. If the interviewer changed, M6 notifies both the old and the new interviewer |
| `round.cancelled` | `slot: {id, start, end}`, `reason` | Successful cancel, including a cancel caused by an M2 cascade (in that case `actor` is the user who cancelled the slot) |

Candidate profile edits (for example, an email change) emit no event (A8).

### 8.2 Audit actions (through the M0 audit service)
| Action | Entity | Metadata (never PII values or file contents) |
|---|---|---|
| `CANDIDATE_CREATED` | Candidate | `duplicateConfirmed` |
| `CANDIDATE_UPDATED` | Candidate | Names of the changed fields only |
| `CANDIDATE_PHOTO_REPLACED`, `CANDIDATE_ID_DOCUMENT_REPLACED` | Candidate | `idDocumentType` |
| `CONSENT_RECORDED` | ConsentRecord | `version`, `scope`, `method` |
| `CANDIDATE_FILE_ACCESSED` | Candidate | `fileKind` (written each time a signed URL is issued) |
| `ROUND_BOOKED` | InterviewRound | `slotId`, `roundNumber` |
| `ROUND_RESCHEDULED` | InterviewRound | `oldSlotId`, `newSlotId`, `reason` |
| `ROUND_CANCELLED` | InterviewRound | `slotId`, `reason`, `triggeredBy` (`HR` or `SLOT_CASCADE`) |
| `CANDIDATE_MARKED_COMPLETE_BY_CANCEL` | Candidate | `roundId` (rule B9) |

## 9. Edge cases

| Case | Behaviour |
|---|---|
| Two HR users book the same slot at the same moment | One succeeds. The other gets `409 SLOT_NOT_AVAILABLE` and the picker refreshes |
| A double-click or network retry on Book | The `Idempotency-Key` returns the first result, and no second round is created |
| A slot is cancelled in M2 while HR has the picker open | Booking returns `409 SLOT_NOT_AVAILABLE` |
| An interviewer is deactivated (M1) and has future booked rounds | Cannot happen: M1 BR-9 blocks the deactivation (`409 USER_HAS_FUTURE_ROUNDS`) until HR reschedules or cancels those rounds. New bookings to an inactive interviewer fail with `INTERVIEWER_INACTIVE` |
| Rescheduling to a slot with a different interviewer | Allowed. The event carries `oldInterviewer` |
| Rescheduling to the same slot | `409 SAME_SLOT` |
| Files were purged (15 days after the last round) and HR wants new rounds | Booking is blocked until a new photo, ID and consent are uploaded |
| Uploading a file to a candidate who is CHECKED_IN | `409 CANDIDATE_ON_CAMPUS` |
| A file upload succeeds but the database write fails | The stored file is deleted (compensating action). No orphaned files |
| A file's extension and content don't match, for example `.jpg` holding a PDF | `415 UNSUPPORTED_FILE_TYPE` |
| The consent text changes while a form is open | `422 CONSENT_VERSION_STALE`. The UI reloads the text and asks again |
| Cancelling the only round of a candidate who is not checked in | Allowed. The status shows "Not scheduled" |
| Timezones | Times are stored in UTC and shown in the campus timezone (one campus) |

## 10. Acceptance criteria

1. HR creates a candidate with a valid photo (JPEG, 2 MB), an ID (PDF, 4 MB), ID type `PASSPORT` and consent. The response is `201`, a `ConsentRecord` row exists with the current version, and audit rows `CANDIDATE_CREATED` and `CONSENT_RECORDED` exist.
2. Creating a candidate without `consent.accepted` returns `422 CONSENT_REQUIRED`, and no candidate, file or consent row is created.
3. A 6 MB photo returns `413`, a `.gif` photo returns `415`, and a `.jpg` file that is really a PDF returns `415`.
4. The candidate detail never contains a raw storage URL. `GET …/files/photo/url` returns a URL that expires within about 5 minutes and stops working after that. An INTERVIEWER or SECURITY user calling that endpoint gets `403`.
5. Booking a `FREE` future slot returns `201` with `roundNumber = 1`, and the slot is now `BOOKED`. Exactly one `round.booked` event is published after commit, with the payload described in section 8.1.
6. Booking a second round gives `roundNumber = 2`. Booking a slot that starts before round 1 ends returns `409 ROUND_ORDER_CONFLICT`.
7. Two concurrent bookings of the same slot: exactly one returns `201`, the other returns `409 SLOT_NOT_AVAILABLE`, and the database holds one non-cancelled round for that slot.
8. Booking a slot that overlaps an existing `SCHEDULED` round of the same candidate returns `409 CANDIDATE_TIME_CONFLICT`.
9. Rescheduling a round: the old slot becomes `FREE`, the new slot `BOOKED`, and the round id and number are unchanged. One `round.rescheduled` event carries both slots. If the new slot is taken, the result is `409` and the old slot is still `BOOKED`.
10. Cancelling with a reason: the round becomes `CANCELLED`, the slot `FREE`, and one `round.cancelled` event is published. Cancelling without a reason returns `400`.
11. Rescheduling or cancelling a `COMPLETED`, `NO_SHOW` or `CANCELLED` round returns `409 ROUND_NOT_MODIFIABLE`.
12. A candidate is checked in with one completed round and one scheduled round, and HR cancels the scheduled round. The candidate's status becomes `INTERVIEW_COMPLETE`, the completion timestamp equals the cancel time, and the event has `candidateOnCampus: true`.
13. Replacing the photo while the candidate is CHECKED_IN returns `409 CANDIDATE_ON_CAMPUS`. When the candidate is not checked in, the replacement succeeds, the old file no longer exists in storage, and a new consent row exists.
14. A candidate with a `FAIL` result cannot be booked (`409 CANDIDATE_REJECTED`). A candidate whose files were purged cannot be booked (`409 CANDIDATE_FILES_MISSING`).
15. The candidate list filtered by status `CHECKED_IN` returns only the candidates that M0's derivation marks CHECKED_IN, and each row's badge matches the detail screen.
16. Every M3 endpoint returns `403` for INTERVIEWER and SECURITY. ADMIN gets `403` on every write endpoint and on file URLs.
17. The consent panel sits above the upload controls, and Save is disabled until the checkbox is ticked (UI test).

## 11. Task mapping

| Task | Covered by |
|---|---|
| T3.1 Create and edit candidates with photo, ID and ID type | §3 Candidate columns, §4.1, §5.2, §6.1–6.2, AC 1, 3, 4, 13 |
| T3.2 DPDP consent text and consent record | §3 ConsentRecord, §4.1 consent fields, §5.3, §6.3, AC 2, 17 |
| T3.3 Book a round into a FREE slot | §4.2 POST rounds, §6.4 B1–B7, AC 5–8, 14 |
| T3.4 Reschedule | §4.2 reschedule, §6.5, AC 9, 11 |
| T3.5 Cancel | §4.2 cancel, §6.6–6.7, AC 10–12 |
| T3.6 Events to M6 | §8.1, B7 outbox, AC 5, 9, 10 |
| T3.7 Candidate list and detail with derived status | §4.1 GET endpoints, §5.1, §5.4, AC 15 |

## 12. Assumptions

- A1. A photo, an ID document and consent are **mandatory at creation**, following the plan's "create a candidate (with photo and ID upload)". There is no draft state.
- A2. Candidates do not log in. HR attests the candidate's consent and records the method. The candidate also sees the notice in the booking email (if M6 includes it).
- A3. Phone numbers default to India (+91) because the product is subject to DPDP.
- A4. One photo file and one ID file per candidate. A PDF can cover both sides of an ID.
- A5. Rounds are kept in chronological order (B5), and round numbers are never renumbered after a cancel.
- A6. A candidate with no active rounds shows "Not scheduled". This label is outside the plan's state list, and M0 should return it (or null) from the derivation.
- A7. One campus visit per day. Re-booking after check-out must be for a later day.
- A8. Profile edits (such as an email or phone change) send no notifications.
- A9. A checked-in candidate whose remaining rounds are all cancelled is treated as interview complete (B9).
- A10. The signed-URL TTL is about 5 minutes. The final value is M0's.

## 13. Open questions

- Q1. **Consent text and grievance contact**: legal or DPO sign-off on the v1 wording, the organisation name and the contact for withdrawal requests.
- Q2. **Consent withdrawal**: should HR have a "withdraw consent" action that deletes the files immediately and cancels future rounds? This spec does not include one.
- Q3. **Re-booking after a gate rejection**: allowed on a later day (the current assumption), or blocked until someone (HR or Admin) reviews it?
- Q4. **ADMIN access to candidate data**: read-only list and detail without files (the current assumption), or no access at all (data minimisation)?
- Q5. **Deleting candidates**: is a hard or soft delete needed, for example for mistaken entries? Right now there is none, and the retention purge removes only files.
- Q6. ~~Interviewer deactivation~~ **Resolved** (README D5): M1 BR-9 blocks deactivation while the interviewer has future booked rounds.
- Q7. **ID document types**: confirm the list (`AADHAAR`, `PAN`, `PASSPORT`, `DRIVING_LICENCE`, `VOTER_ID`, `OTHER`). Also, should only masked Aadhaar be accepted, given UIDAI guidance?
