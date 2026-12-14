-- 0016_notifications_ics_default.sql — M6. Decision O4: attach .ics invites to booked / rescheduled
-- emails and a cancel .ics to cancellation emails. Turn the existing Settings.attach_ics flag on by
-- default (admins can still switch it off in Settings). No schema change.
UPDATE settings SET attach_ics = 1 WHERE id = 1;
