-- 0001_core.sql — M0 Foundation: every shared table, constraint and index.
-- Conventions: ids are TEXT uuids; timestamps are TEXT ISO-8601 UTC ('2026-12-13T10:42:00.000Z',
-- always written via toIso()/clock); booleans are INTEGER 0/1; JSON columns are TEXT.
-- Columns ending in _enc hold AES-256-GCM ciphertext (core/crypto.ts); *_hash are HMAC blind indexes.
-- Number ranges for module migrations: see specs/00-foundation.md §4 (M1 0100–0199 … M7 0700–0799).

-- ───────────────────────────── Users & sessions (M1 auth columns included) ─────────────────────────────
CREATE TABLE users (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  email                 TEXT NOT NULL UNIQUE COLLATE NOCASE CHECK (email = lower(trim(email))),
  role                  TEXT NOT NULL CHECK (role IN ('ADMIN','HR','INTERVIEWER','SECURITY')),
  active                INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  password_hash         TEXT,
  must_change_password  INTEGER NOT NULL DEFAULT 1 CHECK (must_change_password IN (0,1)),
  failed_login_count    INTEGER NOT NULL DEFAULT 0,
  first_failed_login_at TEXT,
  locked_until          TEXT,
  last_login_at         TEXT,
  password_changed_at   TEXT,
  deactivated_at        TEXT,
  deactivated_by        TEXT REFERENCES users(id),
  created_by            TEXT REFERENCES users(id),
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  version               INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX idx_users_role_active ON users(role, active);
CREATE INDEX idx_users_created_at ON users(created_at DESC);

CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id),
  token_hash    TEXT NOT NULL UNIQUE,          -- sha256(raw token); raw token lives only in the cookie
  created_at    TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  expires_at    TEXT NOT NULL,                 -- absolute expiry (12 h); idle expiry = last_seen_at + 60 min
  revoked_at    TEXT,
  revoke_reason TEXT,
  ip            TEXT,
  user_agent    TEXT
);
CREATE INDEX idx_sessions_user ON sessions(user_id, revoked_at);

-- ───────────────────────────── Settings (singleton row id = 1) ─────────────────────────────
CREATE TABLE settings (
  id                               INTEGER PRIMARY KEY CHECK (id = 1),
  overstay_threshold_minutes       INTEGER NOT NULL DEFAULT 15 CHECK (overstay_threshold_minutes BETWEEN 1 AND 240),
  retention_days                   INTEGER NOT NULL DEFAULT 15 CHECK (retention_days BETWEEN 1 AND 365),
  signed_url_ttl_seconds           INTEGER NOT NULL DEFAULT 300 CHECK (signed_url_ttl_seconds BETWEEN 30 AND 900),
  campus_timezone                  TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  campus_name                      TEXT NOT NULL DEFAULT 'Main Campus',
  organisation_name                TEXT NOT NULL DEFAULT 'Example Organisation',
  grievance_contact                TEXT NOT NULL DEFAULT 'privacy@example.com',
  email_sender_address             TEXT,
  email_sender_name                TEXT NOT NULL DEFAULT 'Campus Interviews',
  email_reply_to                   TEXT,
  hr_notification_emails           TEXT NOT NULL DEFAULT '[]',   -- JSON string[]; empty = all active HR users
  security_alert_email             TEXT,                          -- null = all active SECURITY users
  overstay_email_enabled           INTEGER NOT NULL DEFAULT 0 CHECK (overstay_email_enabled IN (0,1)),
  overstay_check_interval_seconds  INTEGER NOT NULL DEFAULT 60,
  purge_run_time_local             TEXT NOT NULL DEFAULT '02:00',
  notification_max_attempts        INTEGER NOT NULL DEFAULT 8,
  attach_ics                       INTEGER NOT NULL DEFAULT 0 CHECK (attach_ics IN (0,1)),
  outcome_correction_window_hours  INTEGER NOT NULL DEFAULT 24,
  consent_text_version             TEXT NOT NULL DEFAULT '2026-12-v1',
  updated_by                       TEXT REFERENCES users(id),
  updated_at                       TEXT NOT NULL,
  version                          INTEGER NOT NULL DEFAULT 1
);
INSERT INTO settings (id, updated_at) VALUES (1, strftime('%Y-%m-%dT%H:%M:%fZ','now'));

-- ───────────────────────────── Candidates, consent, files ─────────────────────────────
CREATE TABLE candidates (
  id                      TEXT PRIMARY KEY,
  full_name               TEXT NOT NULL CHECK (length(full_name) BETWEEN 1 AND 160),
  email_enc               TEXT NOT NULL,
  email_hash              TEXT NOT NULL,
  phone_enc               TEXT NOT NULL,
  phone_hash              TEXT NOT NULL,
  phone_last4             TEXT,                 -- plaintext last 4 digits for the gate search (spec 05 §4.1)
  position                TEXT NOT NULL CHECK (length(position) BETWEEN 1 AND 160),
  id_document_type        TEXT NOT NULL CHECK (id_document_type IN ('AADHAAR','PAN','PASSPORT','DRIVING_LICENCE','VOTER_ID','OTHER')),
  id_document_type_other  TEXT,
  id_document_number_enc  TEXT,                 -- optional, encrypted
  registered_photo_file_id TEXT REFERENCES stored_files(id),
  id_document_file_id     TEXT REFERENCES stored_files(id),
  current_consent_id      TEXT REFERENCES consents(id),
  state                   TEXT NOT NULL DEFAULT 'UNSCHEDULED'
                            CHECK (state IN ('UNSCHEDULED','SCHEDULED','CHECKED_IN','INTERVIEW_COMPLETE','CHECKED_OUT','REJECTED_AT_GATE')),
  interview_completed_at  TEXT,                 -- cached; written only by recomputeCandidateState()
  completion_reason       TEXT CHECK (completion_reason IS NULL OR completion_reason IN ('LAST_ROUND_DONE','REJECTED_MIDWAY')),
  state_computed_at       TEXT NOT NULL,
  files_purged_at         TEXT,
  created_by              TEXT NOT NULL REFERENCES users(id),
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  version                 INTEGER NOT NULL DEFAULT 1,
  CHECK (id_document_type <> 'OTHER' OR id_document_type_other IS NOT NULL)
);
CREATE INDEX idx_candidates_email_hash ON candidates(email_hash);
CREATE INDEX idx_candidates_phone_hash ON candidates(phone_hash);
CREATE INDEX idx_candidates_phone_last4 ON candidates(phone_last4);
CREATE INDEX idx_candidates_state ON candidates(state);
CREATE INDEX idx_candidates_completed ON candidates(interview_completed_at);
CREATE INDEX idx_candidates_name ON candidates(full_name COLLATE NOCASE);

CREATE TABLE consents (
  id                     TEXT PRIMARY KEY,
  candidate_id           TEXT NOT NULL REFERENCES candidates(id),
  consent_text_version   TEXT NOT NULL,
  consent_text_sha256    TEXT NOT NULL,
  scope                  TEXT NOT NULL DEFAULT 'PHOTO_AND_ID' CHECK (scope IN ('PHOTO_AND_ID','PHOTO','ID_DOCUMENT')),
  method                 TEXT NOT NULL CHECK (method IN ('WRITTEN','EMAIL','VERBAL','HR_CONFIRMED_VERBAL','CANDIDATE_SIGNED_PAPER','CANDIDATE_SIGNED_DIGITAL')),
  note                   TEXT CHECK (note IS NULL OR length(note) <= 500),
  captured_by            TEXT NOT NULL REFERENCES users(id),
  captured_at            TEXT NOT NULL,
  withdrawn_at           TEXT,
  withdrawn_recorded_by  TEXT REFERENCES users(id),
  created_at             TEXT NOT NULL
);
CREATE INDEX idx_consents_candidate ON consents(candidate_id, captured_at DESC);

CREATE TABLE stored_files (
  id                 TEXT PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('REGISTERED_PHOTO','REGISTERED_ID_DOCUMENT','GATE_LIVE_PHOTO','GATE_ID_PHOTO')),
  candidate_id       TEXT REFERENCES candidates(id),
  verification_id    TEXT REFERENCES verifications(id),
  storage_key        TEXT NOT NULL UNIQUE,   -- '{env}/files/{yyyy}/{mm}/{id}' — no PII
  content_type       TEXT NOT NULL,
  size_bytes         INTEGER NOT NULL,
  sha256             TEXT NOT NULL,          -- of the plaintext (after EXIF strip)
  encryption_key_id  TEXT NOT NULL,
  uploaded_by        TEXT NOT NULL REFERENCES users(id),
  uploaded_at        TEXT NOT NULL,
  attached_at        TEXT,
  superseded_at      TEXT,
  purge_after        TEXT,
  purged_at          TEXT,
  purge_reason       TEXT CHECK (purge_reason IS NULL OR purge_reason IN ('RETENTION','SUPERSEDED','UNATTACHED','CONSENT_WITHDRAWN'))
);
CREATE INDEX idx_files_candidate ON stored_files(candidate_id);
CREATE INDEX idx_files_verification ON stored_files(verification_id);
CREATE INDEX idx_files_purge_after ON stored_files(purge_after) WHERE purged_at IS NULL;
CREATE INDEX idx_files_unattached ON stored_files(uploaded_at) WHERE attached_at IS NULL;

-- ───────────────────────────── Slots ─────────────────────────────
CREATE TABLE slots (
  id              TEXT PRIMARY KEY,
  interviewer_id  TEXT NOT NULL REFERENCES users(id),
  start_at        TEXT NOT NULL,
  end_at          TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'FREE' CHECK (status IN ('FREE','BOOKED','CANCELLED')),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  cancelled_at    TEXT,
  cancelled_by    TEXT REFERENCES users(id),
  cancel_reason   TEXT CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 500),
  created_by      TEXT NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  version         INTEGER NOT NULL DEFAULT 1,
  CHECK (end_at > start_at),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);
CREATE INDEX idx_slots_interviewer_start ON slots(interviewer_id, start_at);
CREATE INDEX idx_slots_status_start ON slots(status, start_at);
CREATE INDEX idx_slots_start ON slots(start_at);

-- No two non-cancelled slots of one interviewer may overlap ([start, end) half-open).
-- Raises 'SLOT_OVERLAP' (catch it with isConstraintError(err, 'SLOT_OVERLAP')).
CREATE TRIGGER trg_slots_no_overlap_insert
BEFORE INSERT ON slots
WHEN NEW.status <> 'CANCELLED'
BEGIN
  SELECT RAISE(ABORT, 'SLOT_OVERLAP')
  WHERE EXISTS (
    SELECT 1 FROM slots s
    WHERE s.interviewer_id = NEW.interviewer_id AND s.status <> 'CANCELLED'
      AND s.start_at < NEW.end_at AND NEW.start_at < s.end_at
  );
END;

CREATE TRIGGER trg_slots_no_overlap_update
BEFORE UPDATE OF start_at, end_at, status, interviewer_id ON slots
WHEN NEW.status <> 'CANCELLED'
BEGIN
  SELECT RAISE(ABORT, 'SLOT_OVERLAP')
  WHERE EXISTS (
    SELECT 1 FROM slots s
    WHERE s.id <> NEW.id AND s.interviewer_id = NEW.interviewer_id AND s.status <> 'CANCELLED'
      AND s.start_at < NEW.end_at AND NEW.start_at < s.end_at
  );
END;

-- ───────────────────────────── Interview rounds ─────────────────────────────
CREATE TABLE interview_rounds (
  id                 TEXT PRIMARY KEY,
  candidate_id       TEXT NOT NULL REFERENCES candidates(id),
  slot_id            TEXT NOT NULL REFERENCES slots(id),
  round_number       INTEGER NOT NULL CHECK (round_number >= 1),
  status             TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED','COMPLETED','NO_SHOW','CANCELLED')),
  result             TEXT CHECK (result IS NULL OR result IN ('PASS','FAIL','HOLD')),
  feedback           TEXT CHECK (feedback IS NULL OR length(feedback) <= 5000),
  no_show_note       TEXT CHECK (no_show_note IS NULL OR length(no_show_note) <= 1000),
  completed_at       TEXT,             -- = outcome recorded at (COMPLETED or NO_SHOW)
  completed_by       TEXT REFERENCES users(id),
  last_corrected_at  TEXT,
  cancelled_at       TEXT,
  cancelled_by       TEXT REFERENCES users(id),
  cancel_reason      TEXT CHECK (cancel_reason IS NULL OR length(cancel_reason) <= 500),
  cancel_reason_code TEXT CHECK (cancel_reason_code IS NULL OR cancel_reason_code IN ('HR_CANCELLED','SLOT_CASCADE','AUTO_AFTER_FAIL')),
  booked_by          TEXT NOT NULL REFERENCES users(id),
  booked_at          TEXT NOT NULL,
  reschedule_count   INTEGER NOT NULL DEFAULT 0,
  calendar_sequence  INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  version            INTEGER NOT NULL DEFAULT 1,
  -- result only on COMPLETED (result is optional per spec 04 A1)
  CHECK (result IS NULL OR status = 'COMPLETED'),
  CHECK ((status IN ('COMPLETED','NO_SHOW')) = (completed_at IS NOT NULL)),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);
CREATE UNIQUE INDEX uq_rounds_candidate_number_live ON interview_rounds(candidate_id, round_number) WHERE status <> 'CANCELLED';
CREATE UNIQUE INDEX uq_rounds_slot_live ON interview_rounds(slot_id) WHERE status <> 'CANCELLED';
CREATE INDEX idx_rounds_candidate_status ON interview_rounds(candidate_id, status);
CREATE INDEX idx_rounds_slot ON interview_rounds(slot_id);
CREATE INDEX idx_rounds_status ON interview_rounds(status);

-- ───────────────────────────── Gate verification & visits ─────────────────────────────
CREATE TABLE verifications (
  id                            TEXT PRIMARY KEY,
  candidate_id                  TEXT NOT NULL REFERENCES candidates(id),
  guard_id                      TEXT NOT NULL REFERENCES users(id),
  live_photo_file_id            TEXT REFERENCES stored_files(id),
  gate_id_file_id               TEXT REFERENCES stored_files(id),   -- null allowed for NO_ID_PRESENTED rejections
  decision                      TEXT NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  reason_code                   TEXT CHECK (reason_code IS NULL OR reason_code IN ('FACE_MISMATCH','ID_DETAILS_MISMATCH','NO_ID_PRESENTED','ID_DAMAGED_OR_SUSPECT','NOT_SCHEDULED','OTHER')),
  reason                        TEXT CHECK (reason IS NULL OR length(reason) <= 1000),
  prior_rejection_acknowledged  INTEGER NOT NULL DEFAULT 0 CHECK (prior_rejection_acknowledged IN (0,1)),
  campus_visit_id               TEXT,          -- set on APPROVED (the visit it opened)
  idempotency_key               TEXT,
  decided_at                    TEXT NOT NULL,
  files_purged_at               TEXT,
  created_at                    TEXT NOT NULL,
  CHECK (decision = 'APPROVED' OR reason_code IS NOT NULL)
);
CREATE UNIQUE INDEX uq_verifications_idem ON verifications(guard_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX idx_verifications_candidate ON verifications(candidate_id, decided_at DESC);
CREATE INDEX idx_verifications_decision ON verifications(decision, decided_at DESC);
CREATE INDEX idx_verifications_guard ON verifications(guard_id, decided_at DESC);
CREATE INDEX idx_verifications_decided ON verifications(decided_at);

CREATE TABLE campus_visits (
  id                      TEXT PRIMARY KEY,
  candidate_id            TEXT NOT NULL REFERENCES candidates(id),
  verification_id         TEXT NOT NULL UNIQUE REFERENCES verifications(id),
  checked_in_at           TEXT NOT NULL,
  checked_in_by           TEXT NOT NULL REFERENCES users(id),
  checked_out_at          TEXT,
  checked_out_by          TEXT REFERENCES users(id),
  checkout_type           TEXT CHECK (checkout_type IS NULL OR checkout_type IN ('NORMAL','EARLY')),
  checkout_note           TEXT CHECK (checkout_note IS NULL OR length(checkout_note) <= 500),
  overstay_alert_sent_at  TEXT,
  created_at              TEXT NOT NULL,
  updated_at              TEXT NOT NULL,
  CHECK (checked_out_at IS NULL OR checked_out_at >= checked_in_at)
);
CREATE UNIQUE INDEX uq_visits_one_open ON campus_visits(candidate_id) WHERE checked_out_at IS NULL;
CREATE INDEX idx_visits_open ON campus_visits(checked_in_at) WHERE checked_out_at IS NULL;
CREATE INDEX idx_visits_candidate ON campus_visits(candidate_id, checked_in_at DESC);
CREATE INDEX idx_visits_checked_out ON campus_visits(checked_out_at);

-- A visit may only be opened by an APPROVED verification of the same candidate.
CREATE TRIGGER trg_visits_require_approval
BEFORE INSERT ON campus_visits
BEGIN
  SELECT RAISE(ABORT, 'VISIT_REQUIRES_APPROVED_VERIFICATION')
  WHERE NOT EXISTS (
    SELECT 1 FROM verifications v
    WHERE v.id = NEW.verification_id AND v.decision = 'APPROVED' AND v.candidate_id = NEW.candidate_id
  );
END;

-- ───────────────────────────── Audit log (append-only) ─────────────────────────────
CREATE TABLE audit_log (
  id             TEXT PRIMARY KEY,
  occurred_at    TEXT NOT NULL,
  actor_type     TEXT NOT NULL CHECK (actor_type IN ('USER','SYSTEM')),
  actor_user_id  TEXT REFERENCES users(id),
  actor_role     TEXT CHECK (actor_role IS NULL OR actor_role IN ('ADMIN','HR','INTERVIEWER','SECURITY')),
  action         TEXT NOT NULL,
  entity_type    TEXT NOT NULL,
  entity_id      TEXT,
  candidate_id   TEXT,
  summary        TEXT NOT NULL,
  metadata       TEXT,               -- JSON
  request_id     TEXT,
  ip_address     TEXT,
  user_agent     TEXT
);
CREATE INDEX idx_audit_time ON audit_log(occurred_at DESC, id DESC);
CREATE INDEX idx_audit_actor ON audit_log(actor_user_id, occurred_at DESC);
CREATE INDEX idx_audit_action ON audit_log(action, occurred_at DESC);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id, occurred_at DESC);
CREATE INDEX idx_audit_candidate ON audit_log(candidate_id, occurred_at DESC);

CREATE TRIGGER trg_audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_APPEND_ONLY'); END;
CREATE TRIGGER trg_audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'AUDIT_LOG_APPEND_ONLY'); END;

-- ───────────────────────────── Domain events (outbox), notifications, alerts ─────────────────────────────
CREATE TABLE domain_events (
  id              TEXT PRIMARY KEY,   -- = event_id
  type            TEXT NOT NULL,
  schema_version  INTEGER NOT NULL DEFAULT 1,
  payload         TEXT NOT NULL,      -- JSON
  actor_user_id   TEXT,
  occurred_at     TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DISPATCHED','FAILED')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error      TEXT,
  dispatched_at   TEXT
);
CREATE INDEX idx_events_status ON domain_events(status, next_attempt_at);
CREATE INDEX idx_events_type_time ON domain_events(type, occurred_at DESC);

CREATE TABLE processed_events (
  consumer      TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  processed_at  TEXT NOT NULL,
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE notifications (
  id                    TEXT PRIMARY KEY,
  event_id              TEXT REFERENCES domain_events(id),
  channel               TEXT NOT NULL CHECK (channel IN ('EMAIL','IN_APP','SMS')),
  template_key          TEXT NOT NULL,
  recipient_user_id     TEXT REFERENCES users(id),
  recipient_role        TEXT CHECK (recipient_role IS NULL OR recipient_role IN ('ADMIN','HR','INTERVIEWER','SECURITY')),
  recipient_email_enc   TEXT,           -- encrypted address (candidates are not users)
  recipient_email_hash  TEXT,
  candidate_id          TEXT REFERENCES candidates(id),
  round_id              TEXT REFERENCES interview_rounds(id),
  entity_type           TEXT,
  entity_id             TEXT,
  variables             TEXT NOT NULL DEFAULT '{}',   -- JSON template variables (no files, no links to files)
  attachments           TEXT,                         -- JSON (e.g. .ics spec)
  dedupe_key            TEXT NOT NULL UNIQUE,
  status                TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENDING','SENT','FAILED','DEAD','SUPPRESSED','SKIPPED')),
  attempts              INTEGER NOT NULL DEFAULT 0,
  next_attempt_at       TEXT,
  locked_until          TEXT,
  last_error            TEXT,
  provider_message_id   TEXT,
  sent_at               TEXT,
  read_at               TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  CHECK (recipient_user_id IS NOT NULL OR recipient_role IS NOT NULL OR recipient_email_enc IS NOT NULL)
);
CREATE INDEX idx_notifications_status ON notifications(status, next_attempt_at);
CREATE INDEX idx_notifications_recipient ON notifications(recipient_user_id, read_at);
CREATE INDEX idx_notifications_round ON notifications(round_id, created_at);

CREATE TABLE in_app_alerts (
  id               TEXT PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('OVERSTAY')),
  audience_role    TEXT NOT NULL CHECK (audience_role IN ('ADMIN','HR','INTERVIEWER','SECURITY')),
  candidate_id     TEXT REFERENCES candidates(id),
  campus_visit_id  TEXT REFERENCES campus_visits(id),
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  data             TEXT NOT NULL DEFAULT '{}',   -- JSON
  dedupe_key       TEXT NOT NULL UNIQUE,         -- e.g. 'OVERSTAY:{campus_visit_id}'
  created_at       TEXT NOT NULL,
  acknowledged_at  TEXT,
  acknowledged_by  TEXT REFERENCES users(id),
  resolved_at      TEXT,
  resolved_reason  TEXT
);
CREATE INDEX idx_alerts_open ON in_app_alerts(audience_role, created_at DESC) WHERE acknowledged_at IS NULL AND resolved_at IS NULL;
CREATE INDEX idx_alerts_visit ON in_app_alerts(campus_visit_id);

-- ───────────────────────────── Job infrastructure ─────────────────────────────
CREATE TABLE job_locks (
  job_name      TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL,
  locked_until  TEXT NOT NULL
);

CREATE TABLE job_runs (
  id           TEXT PRIMARY KEY,
  job_name     TEXT NOT NULL,
  started_at   TEXT NOT NULL,
  finished_at  TEXT,
  status       TEXT NOT NULL CHECK (status IN ('RUNNING','SUCCESS','PARTIAL','FAILED')),
  counts       TEXT NOT NULL DEFAULT '{}',   -- JSON
  error        TEXT
);
CREATE INDEX idx_job_runs_name ON job_runs(job_name, started_at DESC);

-- ───────────────────────────── Idempotency keys (M3 booking, M5 verification) ─────────────────────────────
CREATE TABLE idempotency_keys (
  scope            TEXT NOT NULL,     -- e.g. 'rounds.book', 'security.verify'
  user_id          TEXT NOT NULL,
  key              TEXT NOT NULL,
  request_hash     TEXT,
  response_status  INTEGER NOT NULL,
  response_body    TEXT NOT NULL,     -- JSON
  created_at       TEXT NOT NULL,
  PRIMARY KEY (scope, user_id, key)
);
