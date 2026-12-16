# Changelog

All notable changes to this project will be documented here.

## Unreleased

### Changed

- Images come through Google's Docker Hub mirror (`mirror.gcr.io`, the same
  digests): the Dockerfile's frontend and Node base, and the test database and
  secret scanner in CI and `compose.yaml`. Docker Hub limits anonymous pulls
  per address, which shared CI runners share, so a direct pull fails builds at
  random. `.github/scripts/check-image-sources.py` (with a self-test) now
  fails CI on any image that would come from Docker Hub.
- The global rail policy (`STANDARD_RAIL_GLOBAL_POLICY_JSON`) no longer stops
  the provider at its envelopes' `validBefore`. The policy is long-lived: its
  envelope hashes feed every listing's `policyVersionHash`, which its splitter
  pins on chain, so it cannot be re-signed with new dates without breaking
  every listing. The provider now checks the policy's signer, network and
  hashes and treats its dates as informational, so the same value keeps
  working after them; before this change a provider refused to start once
  they passed. Runtime envelopes (quote and intake requests, quotes,
  dispatches, status queries, lifecycle grants) keep their expiry: at most
  120 seconds, except a status query, which status reuse v1 (under Added)
  lets live up to 31 days. No wire, schema or configuration change.
- `ProviderResponseSigner` now also names `authorityAddress` and
  `terminalAddress`, which must be exactly the addresses its `authority()`
  and `terminal()` sign with: status reuse v1 compares them to tell whether
  an earlier status answer was signed by the same keys. A fork that builds
  its own signer must add them. A JavaScript signer without them is still
  served, with every status answer signed afresh and none reused.

### Added

- Status reuse v1 for dispatch status reads. Every 200 answer of
  `POST /standard-rail/dispatch/status` now carries the header
  `daski-status-reuse: 1`, which promises the gateway two things. First, a
  `DispatchStatusQueryV1` is accepted while its `validBefore` is at most 31
  days ahead and its `issuedAt` at most 31 days ago; every other check of
  the question is unchanged, and quote requests, intake requests and
  lifecycle grants keep their 120-second lifetime. Second, for a question
  with more than 120 seconds left, while an order's answer is unchanged apart
  from `operations.observedAt`, the provider may return the answer it signed
  earlier, byte for byte (same `observedAt`, signature and terminal
  attestation), so an unchanged order costs no further signature. An answer
  signed by another key is never reused; a shorter question is always signed
  afresh, so a gateway that ignores the header (it sends 60-second questions
  and refuses observations older than 300 seconds) sees no change. The
  memory belongs to each process and is bounded: per gateway audience, order
  and dispatch hash it keeps only the content hash, `observedAt` and the two
  signatures, for at most 10,000 orders, so each replica and each restart
  signs an order's answer once more. Dispatch answers are always signed
  afresh. No schema, migration or configuration change.
- Gateway key rotation without re-issued artifacts. The provider trusted
  exactly one gateway address, `STANDARD_RAIL_GATEWAY_SIGNER`, both for
  runtime envelopes (quote and intake requests, forwarded quotes,
  dispatches, status queries, lifecycle grants) and for long-lived artifacts
  (the global policy envelopes and the runtime bundle's listing
  preparations). Long-lived artifact hashes cover their signatures and are
  bound into splitters, so a new gateway key could not be adopted without
  invalidating every listing. Two optional settings separate the cases:
  `STANDARD_RAIL_GATEWAY_SIGNER_PREVIOUS` keeps the previous signer accepted
  for runtime envelopes while the gateway switches keys, and
  `STANDARD_RAIL_GATEWAY_ARTIFACT_SIGNERS` lists the signers of the carried
  artifacts. Both default to `STANDARD_RAIL_GATEWAY_SIGNER`, so nothing
  changes until they are set; `STANDARD_RAIL_GATEWAY_SIGNER` must now be a
  non-zero address. No wire or schema change.

### Security

- The image installs Debian's 2026-12-16 fix for shadow-utils (CVE-2026-150246):
  `login` and `passwd` 1:4.13.1+dfsg1-0+deb12u1 in the base stage.
- The image installs Debian's 2026-12-09 fixes for util-linux
  (`bsdutils`, `libblkid1`, `libmount1`, `libsmartcols1`, `libuuid1`,
  `mount`, `util-linux` and `util-linux-extra` 2.38.1-5+deb12u4;
  CVE-2026-53613, CVE-2026-13595 and CVE-2026-27456) and glibc (`libc6` and
  `libc-bin` 2.36-9+deb12u15; CVE-2026-136270, CVE-2026-115819 and
  CVE-2026-121758) that the pinned Node base image predates, pinned like the
  others. No code change.
- `ws` moves from 8.21.0 to 8.23.1 for GHSA-37g9-w4hg-h9qr through a new
  `overrides` entry: viem loads it at runtime. The development tools'
  `cross-spawn` moves from 7.0.6 to 7.1.2 (GHSA-ghv9-86vm-4v8m) and
  `minimatch` from 11.0.3 to 11.0.12 (GHSA-cf2h-pxjq-68xw; its override
  rises to `^11.0.10`). No code change.
- The image also installs the Debian security updates for PAM
  (`libpam0g`, `libpam-modules`, `libpam-modules-bin` and `libpam-runtime`
  1.5.2-6+deb12u3, CVE-2025-6020), zstd (`libzstd1` 1.5.4+dfsg2-5+deb12u1,
  CVE-2026-124851) and zlib (`zlib1g` 1:1.2.13.dfsg-1+deb12u1,
  CVE-2026-85091 and CVE-2026-27171), pinned like the others.
- The image installs the Debian security updates for PCRE2
  (`libpcre2-8-0` 10.42-1+deb12u2), Perl (`perl-base` 5.36.0-7+deb12u4) and
  APT (`apt` and `libapt-pkg6.0` 2.6.2) that the pinned Node base image
  predates, in a shared `base` stage for the build and runtime images.
- zod moves from 3.25 to 4.6.7: every zod 3 release is affected by
  GHSA-mrhx-c7xc-m3w5 (high, memory exhaustion while validating oversized
  constrained collections). Zod 4 is stricter about configuration, so check a
  fork's settings before it boots:
  - It refuses `Infinity` for `RATE_LIMIT_GLOBAL_PER_MIN` and
    `RATE_LIMIT_RAIL_PER_MIN`.
  - It refuses integers above 2^53-1 for the `RATE_LIMIT_*_CAPACITY` settings.
  - Configuration error text changes, which matters to a fork that matches
    it in logs.
  - A fork's own zod schemas and error handling must follow the zod 4
    migration: for example `error.errors` is gone, and `required_error` and
    `errorMap` are ignored.
  No schema, wire or provider protocol change in the starter.
