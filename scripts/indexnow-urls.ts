/**
 * The URL list an IndexNow submission carries. Kept apart from the script so
 * the two rules it enforces can be tested without sending anything: a bare
 * path resolves against the site origin, and a URL on any other origin is
 * refused, because IndexNow drops the whole batch for one off-host entry.
 */
export function indexNowUrls(args: readonly string[], origin: string): string[] {
  return args.map((p) => {
    const url = new URL(p, `${origin}/`);
    if (url.origin !== origin) throw new Error(`IndexNow URL must be on ${origin}: ${p}`);
    return url.href;
  });
}
