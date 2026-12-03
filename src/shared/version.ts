// Releases: the desktop app and the LanceroCRM folder both update from this repository's Releases page, and compare
// versions (0.3.140) to find a newer one.

export const REPO = { owner: 'bRootForceSec', repo: 'MortgageProtectionCRM' };
export const RELEASES_PAGE = `https://github.com/${REPO.owner}/${REPO.repo}/releases`;

/** -1, 0 or 1. Plain numeric x.y.z versions, which is what the release builds use. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}
