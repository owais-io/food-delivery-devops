# Trivy image scan: Phase 1

- **Scan date:** 2 January 2027
- **Scanner:** Trivy 0.76.1
- **Policy:** CRITICAL and HIGH findings that have a fix fail the build. Findings with no fix are reported but do not block (`--severity CRITICAL,HIGH --ignore-unfixed --exit-code 1`).

## Results per image

| Image | Base (OS) | Size | C | H | M | L | Unknown | Fixable C+H | Comes from | Result |
|---|---|---|---|---|---|---|---|---|---|---|
| gateway | distroless static (Debian 13.8) | 20.2 MB | 0 | 0 | 0 | 0 | 0 | 0 | none | PASS |
| tracking | distroless static (Debian 13.8) | 25.2 MB | 0 | 0 | 0 | 0 | 0 | 0 | none | PASS |
| frontend | nginx-unprivileged (Alpine 3.24.4) | 90.4 MB | 0 | 9 | 7 | 3 | 0 | 9 | base: busybox, ssl_client | FAIL |
| users | node:24-slim (Debian 12.15) | 347.5 MB | 1 | 34 | 116 | 94 | 12 | 22 | base: npm's bundled `tar` | FAIL |
| orders | node:24-slim (Debian 12.15) | 347.2 MB | 1 | 34 | 116 | 94 | 12 | 22 | base: npm's bundled `tar` | FAIL |
| restaurants | python:3.14-slim (Debian 13.8) | 225.2 MB | 0 | 55 | 108 | 72 | 23 | 1 | base: `setuptools` | FAIL |
| parcels | python:3.14-slim (Debian 13.8) | 231.8 MB | 0 | 55 | 108 | 72 | 23 | 1 | base: `setuptools` | FAIL |
| notifications | python:3.14-slim (Debian 13.8) | 231.8 MB | 0 | 55 | 108 | 72 | 23 | 1 | base: `setuptools` | FAIL |

## Base images scanned alone

| Base image | C | H | M | L | Unknown | Fixable C+H |
|---|---|---|---|---|---|---|
| gcr.io/distroless/static-debian13:nonroot | 0 | 0 | 0 | 0 | 0 | 0 |
| nginx/nginx-unprivileged:1.30.9-alpine | 0 | 9 | 7 | 3 | 0 | 9 |
| node:24.24.0-slim | 1 | 34 | 116 | 94 | 12 | 22 |
| python:3.14.11-slim-trixie | 0 | 55 | 108 | 72 | 23 | 1 |

All base images were scanned by their pinned digest, the same ones used in the Dockerfiles.

## Conclusion

- Every image has exactly the same findings as its base image. The application code and its dependencies add no findings.
- The distroless images (gateway, tracking) have zero findings and are also the smallest.
- The node slim base is on Debian 12 and carries the only CRITICAL (zlib, marked "will not fix" by Debian). Its fixable HIGHs are in `tar`, which is bundled inside npm, a tool the services do not need at runtime.
- The 54 Debian HIGHs in the Python base have no fix yet, so they are reported but don't block. The single blocking finding is `setuptools`.
- The frontend failures are all in Alpine's busybox and have fixes.
- Fixes for the six failing images are still to be decided.
