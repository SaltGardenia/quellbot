/**
 * In-console feedback: what a report is, and what we promise back.
 *
 * The console had one route for "this is broken": a mailto link, which drops
 * the user into a blank compose window with none of the context that would
 * make the report actionable, and no screenshot unless they go and find one.
 * The widget collects the same thing everywhere, attaches the context we
 * already know, and states what happens next.
 *
 * The promise differs by plan and MUST be accurate: telling a free account
 * someone will be in touch within 24 hours is a commitment nobody made.
 *
 * This module holds the rules rather than the transport, so the panel, the
 * endpoint and the email all read the same words and the same limits.
 */

export type FeedbackCategory = 'feature' | 'bug' | 'account' | 'other';

/** The categories, in the order the panel offers them. */
export const FEEDBACK_CATEGORIES: ReadonlyArray<{ id: FeedbackCategory; label: string }> = [
  { id: 'feature', label: 'Feature request' },
  { id: 'bug', label: 'Bug report' },
  { id: 'account', label: 'Account or billing' },
  { id: 'other', label: 'Something else' },
];

/** At most this many screenshots on one report. */
export const MAX_FEEDBACK_IMAGES = 4;
/** Total attachment bytes. Resend carries attachments inline as base64, so this
 *  is the figure that has to stay small; it is stated to the user verbatim. */
export const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024;
/** Room for the fields, the multipart framing and base64 slack on top of the
 *  attachment budget, so an over-size POST is refused by the body reader before
 *  it is ever buffered rather than after. */
export const MAX_FEEDBACK_BODY_BYTES = 6 * 1024 * 1024;
export const MAX_FEEDBACK_MESSAGE_CHARS = 4000;

/** Human form of the attachment budget, for copy. Kept next to the number. */
export const MAX_FEEDBACK_IMAGE_MB = MAX_FEEDBACK_IMAGE_BYTES / (1024 * 1024);

export interface FeedbackImage {
  filename: string;
  /** Sniffed from the bytes, never taken from the sender. */
  contentType: string;
  bytes: Buffer;
}

export interface FeedbackReport {
  category: FeedbackCategory;
  message: string;
  /** Who sent it. */
  login: string;
  plan: 'free' | 'pro';
  /** The address on the account, when there is one, so a reply can reach them. */
  email?: string | undefined;
  /** The console path they were on. */
  page: string;
  /** APP_VERSION, so a report can be tied to what was actually deployed. */
  version: string;
  images: FeedbackImage[];
}

/**
 * What we tell them happens next.
 *
 * Pro is a paid commitment; free is a promise to reply with no clock on it.
 * Never say 24 hours to a free account.
 */
export function feedbackPromise(plan: 'free' | 'pro'): string {
  return plan === 'pro'
    ? 'You are on Pro, so someone from the team will be in touch within 24 hours.'
    : 'We read every report, and we will reply.';
}

export function feedbackCategoryLabel(id: FeedbackCategory): string {
  return FEEDBACK_CATEGORIES.find((c) => c.id === id)?.label ?? 'Something else';
}

/**
 * The image type these bytes actually are, or null.
 *
 * By magic bytes, not by the filename or the declared content type: both are
 * chosen by the sender, so trusting either means an attachment claiming to be
 * a PNG can carry anything at all into the support inbox.
 */
export function sniffImageType(b: Buffer): string | null {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47
    && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && b.subarray(0, 6).toString('latin1').match(/^GIF8[79]a$/)) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const EXTENSION: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

/**
 * A filename safe to put in a mail header.
 *
 * The sender picks this string, and a pasted screenshot often has no usable
 * name at all, so it is rebuilt from the sniffed type rather than repaired.
 */
function safeFilename(raw: string, contentType: string, index: number): string {
  const ext = EXTENSION[contentType] ?? 'bin';
  const base = (raw.split(/[\\/]/).pop() ?? '')
    .replace(/\.[^.]*$/, '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[-.]+/, '')
    .slice(0, 60);
  return `${base || `screenshot-${index + 1}`}.${ext}`;
}

export interface RawUpload {
  filename: string;
  data: Buffer;
}

export type FeedbackValidation =
  | { ok: true; category: FeedbackCategory; message: string; images: FeedbackImage[] }
  | { ok: false; detail: string };

/**
 * Turn what was posted into a report, or say plainly what is wrong with it.
 *
 * Every rejection is a sentence the panel shows as-is, because a validation
 * message the user cannot act on is the same as no message.
 */
export function validateFeedback(input: { category: string; message: string; uploads: RawUpload[] }): FeedbackValidation {
  const category = FEEDBACK_CATEGORIES.find((c) => c.id === input.category)?.id;
  if (!category) return { ok: false, detail: 'Pick what this is about.' };

  const message = input.message.trim();
  if (!message) return { ok: false, detail: 'Tell us what happened, in your own words.' };
  if (message.length > MAX_FEEDBACK_MESSAGE_CHARS) {
    return { ok: false, detail: `That message is longer than ${MAX_FEEDBACK_MESSAGE_CHARS} characters. Trim it and send again.` };
  }

  const uploads = input.uploads.filter((u) => u.data.length > 0);
  if (uploads.length > MAX_FEEDBACK_IMAGES) {
    return { ok: false, detail: `Attach at most ${MAX_FEEDBACK_IMAGES} images.` };
  }
  const images: FeedbackImage[] = [];
  let total = 0;
  for (const [i, u] of uploads.entries()) {
    const contentType = sniffImageType(u.data);
    if (!contentType) {
      const named = u.filename ? `"${u.filename.slice(0, 60)}"` : 'That file';
      return { ok: false, detail: `${named} is not an image. Attach a PNG, JPEG, GIF or WebP screenshot.` };
    }
    total += u.data.length;
    if (total > MAX_FEEDBACK_IMAGE_BYTES) {
      return { ok: false, detail: `Those images come to more than ${MAX_FEEDBACK_IMAGE_MB} MB in total. Send fewer, or smaller ones.` };
    }
    images.push({ filename: safeFilename(u.filename, contentType, i), contentType, bytes: u.data });
  }
  return { ok: true, category, message, images };
}
