# Specs: index, cross-module decisions, open questions

Plan: `C:\Users\hardik.sharma_codita\.claude\plans\now-there-is-a-cheerful-wand.md` · Tasks: [../tasks.md](../tasks.md)

| # | Spec | Owns |
|---|---|---|
| M0 | [00-foundation.md](00-foundation.md) | Schema, derived state, `recomputeCandidateState`, file storage, encryption, audit service and action list, seed data |
| M1 | [01-auth-and-users.md](01-auth-and-users.md) | Login, sessions, RBAC, **permission matrix**, user admin, Settings screen |
| M2 | [02-availability-slots.md](02-availability-slots.md) | Slot CRUD, overlap rules, `reserveSlot` / `releaseSlot` |
| M3 | [03-candidates-and-scheduling.md](03-candidates-and-scheduling.md) | Candidates, uploads, consent, book / reschedule / cancel |
| M4 | [04-interviewer-workflow.md](04-interviewer-workflow.md) | Round outcomes, FAIL cascade, **completion rules** |
| M5 | [05-security-desk.md](05-security-desk.md) | Gate verification, check-in/out, campus lists |
| M6 | [06-notifications-and-jobs.md](06-notifications-and-jobs.md) | **Event contracts**, outbox, emails, in-app alerts, overstay and purge jobs |
| M7 | [07-dashboards-and-audit.md](07-dashboards-and-audit.md) | HR and Admin dashboards, audit viewer, UI shell |

## Cross-module decisions (these override any spec that disagrees)

The 8 specs were written in parallel. These decisions settle the conflicts found when they were checked against each other.

| ID | Decision | Applied in |
|---|---|---|
| D1 | **Event contracts:** 06 §4 is the single source (envelope `event_id`, `type`, `schema_version`, `occurred_at`, `actor_user_id`, `payload`, all snake_case). Canonical names: `round.booked`, `round.rescheduled`, `round.cancelled`, `gate.rejected`, `gate.checked_in`, `visit.checked_out`, `candidate.interview_completed`, `candidate.interview_reopened`, plus the informational `round.completed`, `round.no_show`, `round.outcome_corrected`. Producers may add fields but may not rename them. | 03, 04, 05, 06 |
| D2 | **One state function:** `recomputeCandidateState(candidate_id, tx)` is owned by M0. M3, M4 and M5 call it in the same transaction as every round, verification or visit write. M4's `recomputeCandidateCompletion` was folded into it, and M4 §6.3 supplies its completion rules. | 00, 04 |
| D3 | **Completion timestamp:** set to the time the candidate *becomes* complete. It is kept unchanged while they stay complete and cleared if HR books a new round. It is not taken from min/max of the rounds' `completed_at`. Reason enum: `LAST_ROUND_DONE` \| `REJECTED_MIDWAY`. | 00 §4.3, 04 §6.3, 06 §4 |
| D4 | **FAIL partway:** M4 cancels the candidate's remaining SCHEDULED rounds in the same transaction and emits `round.cancelled` with `reason = AUTO_AFTER_FAIL`. M6 emails only the interviewer, never the candidate. | 04 §6.2, 06 §4 |
| D5 | **Interviewer deactivation:** M1 BR-9. Deactivation is blocked while the interviewer has future SCHEDULED rounds; their future FREE slots are cancelled through M2. | 01, 02, 03 |
| D6 | **Field names:** M0's snake_case schema is authoritative. camelCase names in other specs (e.g. `interviewCompletedAt`, `overstayAlertSentAt`) mean the same M0 column. The JSON casing for the API follows M0's API conventions. | all |
| D7 | **Notification storage:** M6's `DomainEvent`, `Notification` and `InAppAlert` tables (06 §3) replace M0 §3.13. M0's ownership table already gives Notification to M6. | 00, 06 |
| D8 | **Admin and candidate data:** Admin sees no candidate PII or files (M1 + M0), unless the user decides otherwise (OQ-6). | 00, 01, 03, 07 |
| D9 | **What interviewers see:** the registered photo only, with no ID document and no contact details (M0 §5 + M4). | 00, 01, 04 |

## Consolidated open questions (need a user decision)

| ID | Question | Raised by | Recommendation |
|---|---|---|---|
| OQ-1 | Tech stack and hosting | plan O1, M0 | — |
| OQ-2 | Email provider and sender address; self-service password reset depends on it | plan O2, M1, M6 | — |
| OQ-3 | Overstay alert channel: in-app only, or email/SMS too; escalation if not acknowledged | plan O3, M5, M6 | In-app first, email as an option |
| OQ-4 | Attach an .ics invite to booking emails? | plan O4, M6 | Yes (low cost) |
| OQ-5 | Make the round result **mandatory**? The plan says optional, but the FAIL-partway rule depends on it | M4 | Mandatory |
| OQ-6 | Should Admin see candidate data or files, and gate-rejection photos? | M0, M1, M3, M7 | No |
| OQ-7 | Can HR see the audit log viewer? | M1, M7 | Read-only, yes |
| OQ-8 | Aadhaar: accept masked Aadhaar only, or not at all? Confirm the list of ID types | M0, M3 | Masked only |
| OQ-9 | Legal sign-off on the DPDP consent text and grievance contact. Does gate photo capture need its own notice? | M0, M3 | — |
| OQ-10 | How long to keep the audit log and verification records | M0, M7 | — |
| OQ-11 | Rejection email recipients: all HR, or only the HR user who created the candidate | M5, M6 | Creator plus a shared HR inbox |
| OQ-12 | Can a candidate rejected at the gate be rebooked or re-verified, and with what sign-off or cap? | M3, M5 | Allowed, with the acknowledgement already in M5 |
| OQ-13 | Walk-ins or candidates for another day: can HR override at the gate? | M5 | No in v1 |
| OQ-14 | Can interviewers cancel their own BOOKED slots (e.g. when sick)? | M2 | No; ask HR |
| OQ-15 | Correction window for outcomes (24 h by default), and an HR override after it | M4 | Keep 24 h; HR override yes |
| OQ-16 | Email the candidate when rounds are cancelled after a FAIL? | M4 | No (HR tells them) |
| OQ-17 | Should a candidate with only NO_SHOW rounds have their own state? Retention for candidates who never had a round | M0, M6 | — |
| OQ-18 | Shared or personal accounts on the security tablet | M1 | Personal |
| OQ-19 | "Withdraw consent" action and candidate deletion | M3 | Add it (DPDP right to erasure) |
| OQ-20 | Recurring availability, standard slot length, minimum lead time, buffer between slots | M2 | Batch create is enough for v1 |
| OQ-21 | CSV export of the audit log in v1 (capped at 50k rows) | M7 | Yes |
