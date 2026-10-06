-- Which prompt wording produced each run and each activity row, as
-- promptStamp writes it ("build@3", or "review@3, review-synth@1" when a
-- review needed two prompts), so a change in behaviour can be traced to the
-- prompt version that caused it.
--
-- Additive and nullable: rows written before this release keep a null, which
-- the console shows as "not recorded". Nothing else reads or rewrites them.

alter table runs add column if not exists prompt text;
alter table activity add column if not exists prompt text;
