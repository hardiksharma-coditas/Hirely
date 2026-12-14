-- 0013_candidates_idempotency.sql — M3: Idempotency-Key support for POST /api/candidates/:id/rounds (spec 03 §9).
-- A retried booking with the same key (per HR user) returns the first result instead of creating a second round.
CREATE TABLE candidate_booking_idempotency (
  user_id       TEXT NOT NULL REFERENCES users(id),
  idem_key      TEXT NOT NULL CHECK (length(idem_key) BETWEEN 1 AND 128),
  candidate_id  TEXT NOT NULL REFERENCES candidates(id),
  round_id      TEXT NOT NULL REFERENCES interview_rounds(id),
  created_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, idem_key)
);
