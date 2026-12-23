---
name: SheetJS CDN audit false positives
description: How to evaluate OSV findings for SheetJS versions distributed outside npm.
---

SheetJS CE patched releases are distributed from `cdn.sheetjs.com`, but OSV
may leave an advisory's affected range open because its npm metadata has no
matching fixed version. After upgrading the CDN tarball, a dependency audit can
still report the same advisory against the new version.

**Why:** The advisory description can explicitly name a CDN fixed release while
the scanner continues to list every `xlsx` version as affected.

**How to apply:** Upgrade to the newest available CDN release, preserve its
integrity-pinned lock entry, and compare the resolved version with the advisory
description. Report the scanner discrepancy rather than treating a scan
finding alone as proof that the patched CDN version is vulnerable.
