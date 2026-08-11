/**
 * A small, dependency-free glob matcher for path rules in the policy gate.
 * Supports the subset actually used by quellbot config and the hard-deny
 * list: `*` (any run of non-slash chars), `**` (any run including slashes),
 * `?` (single non-slash char), and literal segments. Matching is anchored
 * (whole-path), which is the correct semantics for a path allow/deny rule.
 */

function globToRegExp(glob: string): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        // '**' — match across path separators. Consume an optional trailing '/'.
        i++;
        if (glob[i + 1] === '/') i++;
        re += '.*';
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$.|+()[]{}'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re);
}

const cache = new Map<string, RegExp>();

/** True if `path` matches `glob`. Compiled patterns are cached. */
export function matchGlob(glob: string, path: string): boolean {
  let re = cache.get(glob);
  if (!re) {
    re = globToRegExp(glob);
    cache.set(glob, re);
  }
  return re.test(path);
}

/** True if `path` matches any glob in the list. */
export function matchAny(globs: readonly string[], path: string): boolean {
  return globs.some((g) => matchGlob(g, path));
}
