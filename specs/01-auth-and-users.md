# M1 — Auth, Roles & User Management

Status: Draft · Delivery phase: 1 · Tasks: T1.1–T1.5
Source plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md`

---

## 1. Purpose & scope

M1 gives every other module an authenticated user and a role, and it enforces who can reach which screen and API.

**In scope**
- Email + password login, logout, server-side sessions, password storage, first-login password change, lockout.
- Role-based access control (RBAC) for screens (routes) and APIs, for the roles ADMIN, HR, INTERVIEWER and SECURITY.
- Admin user management: create, edit, change role, deactivate/reactivate, reset password, unlock.
- Admin settings: overstay threshold, retention days, email sender.
- The full role × screen/API permission matrix that every module must enforce.
- Tests proving each role is blocked from the other roles' screens and APIs.

**Out of scope**
- SSO, MFA and self-service "forgot password" by email (see Open questions).
- The shared entities themselves (User, AuditLog, Settings table): owned by M0.
- The Admin dashboard layout (M7, T7.2). M1 supplies the Users and Settings screens that it links to.

## 2. Dependencies

| Depends on | What is used |
|---|---|
| M0 — data model (T0.3) | `User` (id, name, email, role, active) and the `Settings` store. M1 adds auth fields (section 3). |
| M0 — audit service (T0.7) | Every M1 event in section 8 is written through it. |
| M0 — seed (T0.8) | One active user per role, created with a temporary password and `must_change_password = true`. |
| M0 — file storage (T0.5) | Calls M1's authorization check before it issues a signed link. |

| Used by | How |
|---|---|
| M2–M7 | Session → current user; `requirePermission(key)` guard on every route and API; `GET /api/auth/me`. |
| M2, M3 | `GET /api/users/interviewers` to pick an interviewer. Inactive users are excluded. |
| M6 | Reads `overstay_threshold_minutes`, `retention_days`, `email_sender_*` from Settings at each job run or send. |

## 3. Data additions

The fields below are auth-specific. `User` is defined in M0 and is not redefined here.

### 3.1 Extra columns on `User`
| Field | Type | Notes |
|---|---|---|
| password_hash | string | Adaptive salted hash (Argon2id preferred, bcrypt acceptable). Never returned by any API. |
| must_change_password | bool | True after creation or an admin reset. |
| failed_login_count | int | Reset on successful login. |
| locked_until | timestamp, nullable | Set by lockout (BR-6). |
| last_login_at | timestamp, nullable | |
| password_changed_at | timestamp | |
| deactivated_at / deactivated_by | timestamp / user id, nullable | Set on deactivate, cleared on reactivate. |
| created_at / updated_at | timestamp | |

Constraint: `email` is unique, case-insensitive (stored lower-cased and trimmed).

### 3.2 New table `Session`
| Field | Type | Notes |
|---|---|---|
| id | id | |
| user_id | FK → User | |
| token_hash | string | Hash of the opaque random token (≥ 128 bits). The raw token exists only in the cookie. |
| created_at, last_seen_at, expires_at | timestamp | Idle and absolute expiry (BR-4). |
| revoked_at | timestamp, nullable | Set on logout, deactivation, role change or password change/reset. |
| ip, user_agent | string | Diagnostic only. |

### 3.3 Settings keys (values stored in M0's `Settings`, schema and rules owned by M1)
| Key | Type | Default | Allowed |
|---|---|---|---|
| overstay_threshold_minutes | int | 15 | 1–240 |
| retention_days | int | 15 | 1–90 |
| email_sender_address | email | none (must be set before M6 sends) | valid email address |
| email_sender_name | string | "Campus Interviews" | 1–100 chars |

Every row also stores `updated_by` and `updated_at`.

## 4. API endpoints

Conventions: JSON bodies; the session is an opaque token in a `Secure; HttpOnly; SameSite=Lax` cookie; state-changing requests require a CSRF token (header `X-CSRF-Token`, issued by `/api/auth/me` and on login).
Error body: `{ "error": { "code": "STRING", "message": "human text", "details": {…} } }`.

Common errors on every protected endpoint: `401 UNAUTHENTICATED` (no or expired session), `403 FORBIDDEN` (role lacks permission), `403 PASSWORD_CHANGE_REQUIRED` (BR-3), `403 CSRF_INVALID`, `422 VALIDATION_ERROR` (with per-field `details`).

### 4.1 Auth (any user)
| Method & path | Request | Success | Errors |
|---|---|---|---|
| `POST /api/auth/login` (public) | `{ email, password }` | `200 { user: {id,name,email,role}, mustChangePassword, csrfToken, landingPath }` and sets the cookie | `401 INVALID_CREDENTIALS` (unknown email, wrong password or inactive user: one message for all), `423 ACCOUNT_LOCKED { lockedUntil }`, `429 RATE_LIMITED` |
| `POST /api/auth/logout` | — | `204`, session revoked, cookie cleared | `401` |
| `GET /api/auth/me` | — | `200 { user, permissions: [keys], mustChangePassword, csrfToken }` | `401` |
| `POST /api/auth/change-password` | `{ currentPassword, newPassword }` | `204`; clears `must_change_password`; revokes all of the user's other sessions | `401 INVALID_CREDENTIALS` (wrong current password), `422 PASSWORD_POLICY` (BR-2), `422 PASSWORD_REUSED` (same as current) |

### 4.2 User management (ADMIN only, permission `users.manage`)
| Method & path | Request | Success | Errors |
|---|---|---|---|
| `GET /api/admin/users` | query: `q` (name/email), `role`, `active`, `page`, `pageSize` (≤100), `sort` | `200 { items: [UserSummary], total, page, pageSize }` | — |
| `GET /api/admin/users/{id}` | — | `200 UserDetail` (no hash) | `404 USER_NOT_FOUND` |
| `POST /api/admin/users` | `{ name, email, role, temporaryPassword? }` | `201 { user, temporaryPassword }`. If no password is given, one is generated and **returned once only**. `must_change_password = true`. | `409 EMAIL_TAKEN`, `422` |
| `PATCH /api/admin/users/{id}` | any of `{ name, email, role }` | `200 UserDetail`. A role or email change revokes the user's sessions. | `404`, `409 EMAIL_TAKEN`, `409 LAST_ADMIN`, `409 SELF_ROLE_CHANGE`, `409 USER_HAS_FUTURE_ROUNDS` (role change away from INTERVIEWER, BR-9) |
| `POST /api/admin/users/{id}/deactivate` | `{ reason? }` | `200 UserDetail` (`active=false`); all sessions revoked | `404`, `409 SELF_DEACTIVATE`, `409 LAST_ADMIN`, `409 USER_HAS_FUTURE_ROUNDS { count }`, `409 ALREADY_INACTIVE` |
| `POST /api/admin/users/{id}/reactivate` | — | `200 UserDetail` | `404`, `409 ALREADY_ACTIVE` |
| `POST /api/admin/users/{id}/reset-password` | `{ temporaryPassword? }` | `200 { temporaryPassword }` (returned once); sets `must_change_password`; clears lockout; revokes sessions | `404`, `409 USER_INACTIVE` |
| `POST /api/admin/users/{id}/unlock` | — | `204`; clears `locked_until` and `failed_login_count` | `404` |

`UserSummary` = `{ id, name, email, role, active, lastLoginAt, locked }`. `UserDetail` = summary + `{ mustChangePassword, createdAt, updatedAt, deactivatedAt, deactivatedBy }`.

### 4.3 Settings (ADMIN only, permission `settings.manage`)
| Method & path | Request | Success | Errors |
|---|---|---|---|
| `GET /api/admin/settings` | — | `200 { overstayThresholdMinutes, retentionDays, emailSenderAddress, emailSenderName, updatedAt, updatedBy }` | — |
| `PUT /api/admin/settings` | the full object above, minus the `updated*` fields | `200` same shape | `422` with per-field details |

Internal (not HTTP): `getSetting(key)` for M5/M6, which returns the stored value or the default.

### 4.4 Directory lookup
| Method & path | Who | Success |
|---|---|---|
| `GET /api/users/interviewers` | HR, INTERVIEWER | `200 [{ id, name }]`: active INTERVIEWER users only, no emails |

## 5. Screens & UX

| Screen | Route | Role | Content and behaviour |
|---|---|---|---|
| Login | `/login` | public | Email and password fields, submit. Shows the generic error, a lockout message with the unlock time, and a rate-limit message. An already-logged-in user is redirected to their landing page. |
| Change password | `/account/password` | all | Current, new and confirm fields, with the policy hint. **Forced** (no other navigation) while `must_change_password` is set. |
| Header / user menu | all pages | all | User name, role badge, "Change password", "Log out". Navigation shows only the items the role is allowed to see. |
| Users list | `/admin/users` | ADMIN | Table: name, email, role, status (Active / Inactive / Locked), last login. Search, role and status filters, pagination. "Add user" button. |
| Add / edit user | `/admin/users/new`, `/admin/users/{id}` | ADMIN | Name, email, role (select). On create, a one-time modal shows the temporary password with a copy button and the warning "This will not be shown again". Buttons: Deactivate/Reactivate, Reset password, Unlock (shown only when locked). The Deactivate confirm dialog shows a blocking message if the user has future rounds. |
| Settings | `/admin/settings` | ADMIN | Overstay threshold (minutes), retention days, sender address and name. Inline validation. Lowering retention days shows a warning: "Files older than the new limit will be deleted at the next daily purge." Shows last updated by and when. |
| 403 page | `/forbidden` | all | "You don't have access to this page", with a link to the user's landing page. |

**Landing page after login**: ADMIN → `/admin` (M7 admin dashboard, falling back to `/admin/users` until M7 exists) · HR → `/hr` · INTERVIEWER → `/interviewer` · SECURITY → `/security`.
**Session expiry**: the next API call returns 401 and the UI redirects to `/login?next=<path>`. After login, `next` is honoured only if the role may open it; otherwise the user goes to the landing page.
Screens must work on a phone or tablet browser (the security desk is mobile).

## 6. Business rules & validation

| # | Rule |
|---|---|
| BR-1 | Login identity is the email (case-insensitive). Only `active = true` users can log in or keep a session. |
| BR-2 | Password policy: 10–128 characters, not equal to the email, not in a common-password list. No forced character classes and no periodic expiry. |
| BR-3 | While `must_change_password` is true, only `/api/auth/me`, `/api/auth/change-password` and `/api/auth/logout` are allowed. Everything else returns `403 PASSWORD_CHANGE_REQUIRED`. |
| BR-4 | Session idle timeout is 60 min; absolute lifetime is 12 h (it covers one security shift). Both are deployment config, not Admin settings. Every request extends `last_seen_at`. A new session token is issued at login (no session fixation). |
| BR-5 | Authorization is enforced **server-side on every API** from the current DB role and active flag, on every request. Hiding UI is not access control. Any unlisted endpoint is denied by default. |
| BR-6 | Lockout: 5 failed logins within 15 min lock the account for 15 min. Login is also rate-limited per IP (for example 20 attempts per 5 min). |
| BR-7 | Each user has exactly one role. Role → permission mapping is fixed in code (section 7) and is not editable from the UI. |
| BR-8 | There must always be at least one active ADMIN. An admin cannot deactivate themself or change their own role. |
| BR-9 | An INTERVIEWER with future `SCHEDULED` rounds cannot be deactivated or moved to another role (`409 USER_HAS_FUTURE_ROUNDS`). HR must reschedule or cancel those rounds first. On deactivation, the interviewer's future `FREE` slots are set to `CANCELLED` through M2's slot service (each one audited). |
| BR-10 | Users are never hard-deleted: audit, verification and round records reference them. Inactive users still show by name in historical records. |
| BR-11 | Name: 1–100 chars, trimmed. Email: valid format, ≤ 254 chars, unique. Role: one of the four enum values. |
| BR-12 | Settings: see the ranges in 3.3. A change takes effect at the next job run or send (no restart needed). The overstay threshold is applied to visits not yet alerted. Retention is applied by the next purge run using the current value. |
| BR-13 | Temporary passwords (generated or typed by the admin) follow BR-2. Generated ones are ≥ 16 random characters. They are shown once and never logged. |
| BR-14 | Password hashes, session tokens, temporary passwords and CSRF tokens never appear in logs, audit rows or API responses (except the one-time temp password response). |

## 7. Permission matrix

Legend: **F** = full · **Own** = only records tied to the current user · **R** = read-only · **Today** = only candidates with a round today or an open CampusVisit · **—** = denied (403, and the item is hidden from navigation).
Exact paths belong to each module's spec. The permission keys below are the contract: every module's endpoints must map to one of them.

### 7.1 Screens
| Module | Screen | ADMIN | HR | INTERVIEWER | SECURITY |
|---|---|---|---|---|---|
| M1 | Login, change password, log out | F | F | F | F |
| M1 | Users list / add / edit | F | — | — | — |
| M1 | Settings | F | — | — | — |
| M2 | Slots calendar / list | — | F (all interviewers) | Own | — |
| M3 | Candidate list / detail / create / edit | — | F | — | — |
| M3 | Book / reschedule / cancel round | — | F | — | — |
| M4 | My upcoming rounds | — | — | Own | — |
| M4 | Candidate detail (read-only) | — | — | Own (candidates with a round assigned to them) | — |
| M4 | Complete round / mark no-show | — | — | Own | — |
| M5 | Today's candidates search | — | — | — | Today |
| M5 | Verify (side-by-side, approve/reject) | — | — | — | Today |
| M5 | On campus now / Interview done, still on campus | — | — | — | F |
| M5 | Check-out | — | — | — | F |
| M6 | In-app overstay alerts | — | — | — | F |
| M7 | HR dashboard (incl. gate rejections) | — | F | — | — |
| M7 | Admin dashboard | F | — | — | — |
| M7 | Audit log viewer | F | — | — | — |

### 7.2 APIs (permission keys)
| Key | Covers | ADMIN | HR | INTERVIEWER | SECURITY |
|---|---|---|---|---|---|
| `auth.self` | login, logout, me, change-password | ✔ | ✔ | ✔ | ✔ |
| `users.manage` | `/api/admin/users/**` | ✔ | — | — | — |
| `settings.manage` | `/api/admin/settings` | ✔ | — | — | — |
| `users.lookup.interviewers` | `GET /api/users/interviewers` | — | ✔ | ✔ | — |
| `slots.read` | list/get slots | — | ✔ all | ✔ own | — |
| `slots.manage` | create/edit/cancel slots | — | ✔ any interviewer | ✔ own | — |
| `candidates.manage` | candidate CRUD, consent record | — | ✔ | — | — |
| `candidates.read.assigned` | candidate detail for an interviewer | — | — | ✔ own | — |
| `rounds.schedule` | book / reschedule / cancel round | — | ✔ | — | — |
| `rounds.complete` | complete / no-show | — | — | ✔ own | — |
| `files.candidate.photo` | signed link to registered photo | — | ✔ | ✔ own (see A-6) | ✔ Today |
| `files.candidate.id` | signed link to registered ID document | — | ✔ | — | ✔ Today |
| `files.verification` | signed link to gate live photo / ID capture | — | ✔ (rejections) | — | ✔ Today |
| `security.search` | today's candidates | — | — | — | ✔ |
| `security.verify` | approve / reject (check-in) | — | — | — | ✔ |
| `campus.lists` | on-campus and still-on-campus lists | — | — | — | ✔ |
| `campus.checkout` | check-out | — | — | — | ✔ |
| `alerts.security` | read / acknowledge overstay alerts | — | — | — | ✔ |
| `dashboard.hr` | HR dashboard APIs, gate rejection list | — | ✔ | — | — |
| `dashboard.admin` | Admin dashboard APIs | ✔ | — | — | — |
| `audit.read` | audit log viewer APIs | ✔ | — | — | — |
| (system) | background jobs (M6) | run as the system actor `SYSTEM`, not through HTTP | | | |

"Own" checks return **404** (not 403) when the record exists but belongs to someone else, so other users' IDs are not revealed. A role-level denial returns **403**.

## 8. Audit events emitted

All are written via the M0 audit service. `actor` = the acting user (null for unknown-email login failures); `entity` = `User:{id}` or `Settings`; extra details go in the audit metadata (see A-4).

| Action | When | Metadata |
|---|---|---|
| `AUTH_LOGIN_SUCCESS` | successful login | ip, user agent |
| `AUTH_LOGIN_FAILED` | wrong password, unknown email, inactive user | attempted email (lower-cased), reason code, ip |
| `AUTH_ACCOUNT_LOCKED` | lockout triggered | lockedUntil |
| `AUTH_LOGOUT` | explicit logout | — |
| `AUTH_PASSWORD_CHANGED` | user changes their own password | — |
| `AUTH_ACCESS_DENIED` | 403 on an API (not 404 own-checks) | method, path, required key |
| `USER_CREATED` | admin creates a user | name, email, role |
| `USER_UPDATED` | name or email changed | changed fields: old → new |
| `USER_ROLE_CHANGED` | role changed | old role → new role |
| `USER_DEACTIVATED` / `USER_REACTIVATED` | status change | reason, number of slots cancelled |
| `USER_PASSWORD_RESET` | admin reset | — (never the password) |
| `USER_UNLOCKED` | admin unlock | — |
| `SETTINGS_UPDATED` | settings saved | each changed key: old → new |

Session expiry is not audited.

## 9. Edge cases

| Case | Expected behaviour |
|---|---|
| A user is deactivated while logged in | Their next request returns 401 (sessions revoked, and the active flag is checked per request). |
| A role is changed while the user is logged in | Sessions are revoked. After re-login they see the new role's landing page and permissions. |
| Login with different email casing or spaces | Treated as the same account. |
| An unknown email vs a wrong password vs an inactive account | Identical 401 response and similar timing (a dummy hash check runs for unknown emails). |
| The last active admin tries to deactivate themself or change their role | `409 SELF_DEACTIVATE` / `SELF_ROLE_CHANGE`. Another admin demoting the last admin gets `409 LAST_ADMIN`. |
| Two admins edit the same user at once | Last write wins. Both changes are audited (no locking in v1). |
| An email address is reused by a new person after the old account was deactivated | `409 EMAIL_TAKEN`. The admin must change the old account's email first (for example by adding a suffix), which keeps history intact. |
| An interviewer with future rounds is deactivated | `409 USER_HAS_FUTURE_ROUNDS { count }`. The UI lists the rounds and links HR to them. |
| A locked user has the correct password | Still `423` until `locked_until` passes or an admin unlocks or resets. |
| Retention days lowered from 15 to 7 | Accepted with the UI warning. The next purge removes files older than 7 days after the last round. |
| `email_sender_address` not configured | M6 must not send; M6 logs the error and shows a banner on the Admin dashboard. M1 allows saving other settings while it is empty only on first setup (GET returns null). |
| Shared security tablet, guard forgets to log out | Idle timeout of 60 min. The next guard must log out and log in as themself; actions are attributed to the logged-in user. |
| A deep link to a forbidden page after login | Redirected to `/forbidden`, then to the landing page. |
| An API is called with a valid session but no CSRF token on POST/PUT/PATCH/DELETE | `403 CSRF_INVALID`. |

## 10. Acceptance criteria

1. **Login**: a seeded active user with correct credentials gets 200, a session cookie (`HttpOnly`, `Secure`) and the correct `landingPath` for their role.
2. Wrong password, unknown email and an inactive user all get `401 INVALID_CREDENTIALS` with the same message.
3. After 5 failed attempts in 15 min, the 6th attempt (even with the correct password) gets `423` until 15 min pass or an admin unlocks.
4. **Logout** revokes the session. Reusing the old cookie gets 401.
5. A session idle for more than 60 min, or older than 12 h, gets 401.
6. A newly created user must change their password: any other API returns `403 PASSWORD_CHANGE_REQUIRED` until the change succeeds. After the change, other sessions of that user are revoked.
7. Password hashes are never present in any API response or log. A stored hash is not the plaintext and uses an adaptive algorithm.
8. **Admin CRUD**: an admin can create (temp password shown once), edit name/email/role, deactivate, reactivate, reset password and unlock. Each action writes the matching audit event from section 8.
9. Creating a user with an existing email (in any case) returns `409 EMAIL_TAKEN`.
10. Deactivating or demoting the last active admin returns `409 LAST_ADMIN`. An admin acting on themself returns `409 SELF_*`.
11. Deactivating an interviewer with a future SCHEDULED round returns `409 USER_HAS_FUTURE_ROUNDS`. Without such rounds, deactivation succeeds and their future FREE slots become CANCELLED.
12. A deactivated user's open session is rejected on its next request.
13. **Settings**: GET returns the defaults (15, 15, null, "Campus Interviews") on a fresh install. PUT with out-of-range values returns 422 with field errors. A valid PUT persists the values, writes `SETTINGS_UPDATED` with old → new values, and M6 picks them up without a restart.
14. **RBAC (T1.5)**: an automated test iterates every screen route and every API in section 7 for each of the 4 roles plus an anonymous user. Anonymous gets 401 (APIs) or a redirect to `/login` (screens). A role without the key gets 403 (or 404 for own-record checks). A role with the key gets 2xx. This test is part of CI and fails if a new endpoint has no permission key.
15. An interviewer requesting another interviewer's slot, round or candidate gets 404.
16. Security cannot fetch a signed link for a candidate who has no round today and no open visit (403).
17. Navigation for each role shows only the screens allowed in 7.1.

## 11. Task mapping

| Task | Covered by |
|---|---|
| T1.1 Login, logout, session, password storage | §3.1–3.2, §4.1, §5 (Login, Change password), BR-1–BR-4, BR-6, BR-13–14; AC 1–7 |
| T1.2 RBAC for routes and APIs | §7 (permission keys and matrix), BR-5, BR-7; AC 14–17 |
| T1.3 Admin user create / edit / deactivate / roles | §4.2, §5 (Users screens), BR-8–BR-11; AC 8–12 |
| T1.4 Admin settings screen | §3.3, §4.3, §5 (Settings), BR-12; AC 13 |
| T1.5 Tests: each role blocked from other roles | §7, §10 AC 14–17 (also feeds V4) |

## 12. Assumptions

- **A-1** Local email + password accounts. No SSO or MFA in v1.
- **A-2** No self-service password reset by email in v1, because the email provider is undecided (O2). The admin resets passwords and passes the temporary one on out of band.
- **A-3** ADMIN is **not** a superuser: it manages users, settings and the audit log, and does not see candidate data, photos or IDs (least privilege, DPDP). The plan's "each role is blocked from the other roles' screens" supports this.
- **A-4** M0's AuditLog has (or will add) a metadata/details field for old → new values. If it does not, M1 events still record actor, action, entity and timestamp.
- **A-5** The `Settings` table/store is created by M0 (T0.3). M1 owns its keys, defaults and validation.
- **A-6** Interviewers may see the registered photo of their own candidates (to recognise them), but not the ID document. M4 may tighten this.
- **A-7** HR has no access to security desk screens, and Security has no access to scheduling. HR sees gate status and rejections through the HR dashboard (M7).
- **A-8** HR can view gate verification images only for REJECTED verifications (for follow-up), until the retention purge removes them.
- **A-9** Session timeouts (60 min idle, 12 h absolute) are deployment config, not Admin settings.
- **A-10** Retention days are capped at 90 to keep with the plan's privacy intent. The default stays 15 as in the plan.
- **A-11** One role per user, as in the plan's User model. A person who needs two roles needs two accounts.

## 13. Open questions

1. Should we use the organization's SSO (for example Google Workspace or Microsoft Entra) instead of local passwords? Is MFA required for ADMIN?
2. Once the email provider is chosen (O2), should we add self-service "forgot password" and email delivery of temporary passwords?
3. Should ADMIN get read-only access to operational screens (candidates, campus lists), or stay strictly separated (A-3)? Should HR also see the audit log viewer?
4. Security tablets: is each guard given a personal account (assumed), or is a shared desk account acceptable?
5. Overstay alert channel (O3): if email or SMS is chosen, should the Settings screen get an on/off toggle and recipient list? (It is not included yet.)
6. Do legal/DPDP rules require a fixed retention period, which would make `retention_days` read-only, or a different allowed range than 1–90?
7. Should interviewers see the candidate's registered photo (A-6)?
