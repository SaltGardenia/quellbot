/**
 * Release notes: when a release is published, draft categorized notes from the
 * commits since the previous release, as an advisory commit comment on the
 * tag. It never edits the release itself. A repository turns it off with
 * `releaseNotes.enabled: false` on its default branch, and the monthly cap
 * holds it like any other model call.
 */
import { promptNote, promptPerStyle, promptStamp, renderPrompt } from '../../prompts/index.ts';
import { logger } from '../../shared/log.ts';
import { releaseNotesUserPrompt } from './prompt.ts';
import type { WebhookPayload } from '../../webhooks/payload.ts';
import { activityRecorder } from '../shared/activity.ts';
import { renderComment } from '../shared/comment.ts';
import type { FeatureDeps } from '../shared/deps.ts';
import { resolveEngine } from '../shared/engine.ts';
import { webhookTarget } from '../shared/preamble.ts';
import { defaultBranchConfig } from '../shared/repo-config.ts';

const log = logger('release-notes');

const SYSTEM_RELEASE = promptPerStyle((style) => renderPrompt('release-notes', {}, style));

export interface ReleaseNotesFeature {
  /** Draft notes for a published release. Background work: never throws. */
  draft(payload: WebhookPayload): Promise<void>;
}

export function createReleaseNotesFeature(deps: FeatureDeps): ReleaseNotesFeature {
  const recordActivity = activityRecorder(deps.activity);

  async function draft(payload: WebhookPayload): Promise<void> {
    const t = await webhookTarget(deps, payload, payload.release?.tag_name ? payload.release : null);
    if (!t) return;
    const { owner, repo, repoFullName, repoId, installationId, accountLogin, subject: rel } = t;
    const tag = rel.tag_name!;
    try {
      const { github } = await deps.github.forRepo(installationId, owner, repo);
      const repoConfig = await defaultBranchConfig(github, repoId);
      if (!repoConfig.releaseNotes.enabled) {
        log.info(`${repoFullName} ${tag}: release notes are off for this repository`);
        return;
      }
      // Drafting is a model call like any other, so the monthly cap holds it.
      if (await t.overCap()) {
        log.info(`${repoFullName} ${tag}: notes skipped, monthly budget cap reached for ${accountLogin}`);
        return;
      }
      // Previous non-draft tag = the baseline for "what changed".
      const releases = await github.listReleases(10);
      const prev = releases.find((r) => !r.draft && r.tag_name !== tag)?.tag_name;
      if (!prev) {
        log.info(`${repoFullName} ${tag}: no previous release; skipping notes`);
        return;
      }
      const commits = await github.listCommitsBetween(prev, tag);
      if (!commits.length) {
        log.info(`${repoFullName} ${tag}: no commits since ${prev}; skipping`);
        return;
      }
      const ctx = await resolveEngine(deps, github, accountLogin, repoFullName);
      if (!ctx) {
        log.info('no credential; skipping');
        return;
      }
      const userContent = releaseNotesUserPrompt({ tag, name: rel.name, previousTag: prev, commits });
      const res = await ctx.run(ctx.cred, ctx.model, SYSTEM_RELEASE[repoConfig.comments.style], userContent);
      if (!res?.text.trim()) {
        log.info('model returned no notes; skipping');
        return;
      }
      const tagSha = (await github.getCommit(tag).catch(() => null)) ? tag : null;
      const body = renderComment({
        heading: `quellbot · release notes draft for ${tag}`,
        body: res.text.trim(),
        footer: `<sub>Drafted from ${commits.length} commit(s) since ${prev} · ${promptNote([promptStamp('release-notes')])} · advisory only, paste into the release if useful.${rel.html_url ? ` <a href="${rel.html_url}">View the release</a>.` : ''}</sub>`,
      });
      if (tagSha) await github.createCommitComment(tag, body);
      log.info(`${repoFullName} ${tag}: notes drafted (${commits.length} commits since ${prev})`);
      await recordActivity(accountLogin, repoFullName, 'review', tag, {
        usage: res.usage,
        costUsd: res.costUsd,
        model: ctx.model,
        note: `Drafted release notes for ${tag}`,
        url: rel.html_url,
        prompt: promptStamp('release-notes'),
      });
    } catch (err) {
      log.error('drafting failed', { err });
    }
  }

  return { draft };
}
