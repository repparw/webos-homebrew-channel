export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (number | string)[];
}

const SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;
const NUMERIC_RE = /^\d+$/;

/**
 * Parses a SemVer 2.0.0 version string (with optional leading "v" and 1-3 core segments).
 * Build metadata (+...) is stripped and ignored for precedence per SemVer 2.0.0.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string') return null;

  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;

  const prerelease: (number | string)[] = [];
  if (match[4] !== undefined) {
    const ids = match[4].split('.');
    if (ids.some((id) => !id)) return null;
    ids.forEach((id) => {
      prerelease.push(NUMERIC_RE.test(id) ? parseInt(id, 10) : id);
    });
  }

  return {
    major: parseInt(match[1] ?? '0', 10),
    minor: parseInt(match[2] ?? '0', 10),
    patch: parseInt(match[3] ?? '0', 10),
    prerelease,
  };
}

/**
 * Compares two SemVer 2.0.0 strings.
 * Returns 1 if a > b, -1 if a < b, 0 if equal or either string is unparseable.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;

  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai !== bi) {
      const aNum = typeof ai === 'number';
      const bNum = typeof bi === 'number';
      if (aNum && bNum) return ai > bi ? 1 : -1;
      if (aNum !== bNum) return aNum ? -1 : 1;
      return String(ai) > String(bi) ? 1 : -1;
    }
  }

  return 0;
}

/**
 * Returns true if remoteVersion has strictly higher SemVer precedence than installedVersion.
 */
export function isVersionNewer(installedVersion: string, remoteVersion: string): boolean {
  return compareSemver(remoteVersion, installedVersion) > 0;
}
