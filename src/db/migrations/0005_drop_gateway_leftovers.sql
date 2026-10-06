-- Remove what the retired model gateway left behind. Runners call the model
-- directly with the account's own credential; the runner enforces each run's
-- turn, spend and time limits itself and reports back what the run cost and
-- why it stopped. Nothing mints a per-run gateway token any more, and nothing
-- records an abort reason from outside the run.
--
-- gateway_tokens only held hashed tokens for runs that are long finished.
-- abort_reason is superseded by error_code, which every run that stopped for
-- a reason already carries, so no data needs carrying across. A run's cost,
-- status and error code stay on the runs table.

drop table if exists gateway_tokens;
alter table runs drop column if exists abort_reason;
