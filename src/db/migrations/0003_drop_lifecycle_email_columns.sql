-- Remove the one-time lifecycle mail: the welcome email and the "first result"
-- email are gone, and only the optional alert mail remains. Alert mail keeps
-- its own throttle in alerts.email_sent_at, so nothing else changes.
--
-- The two columns only recorded when those one-time emails were sent. Nothing
-- reads them any more, and no other data depends on them.

alter table accounts drop column if exists welcome_email_at;
alter table accounts drop column if exists first_result_email_at;
