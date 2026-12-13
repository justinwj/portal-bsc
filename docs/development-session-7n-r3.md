# Session 7N-R3 ? Managed storage failure diagnostics and recovery

Development started at `2d00fe39d68604b1fac914495685bfee3785baf2`. The incident was reported against 7N-R2, commit `dcffc04ede4a3a629c9a16ebffa8917eb024bfa7`, image `sha256:82c3e6e921a4b296bc93668632e7442aaec9804454cd59323b6e8224cedcf4ce`. This report accompanies the correction on `codex/portal-bsc-r1-fixes`. Validation used disposable development data.

## Incident and confirmed mechanism

On December 13, 2026, a 9,656-byte UTF-8 Markdown upload failed with the generic managed-storage unavailable response. The reported format check passed. The reported production inspection found healthy infrastructure, valid storage identity, complete quotas, zero reserved bytes, and 20 objects matching 14 committed and six recycled files. The other seven managed records were four aborted and three purged. The operator checked for active transfers, restarted only the application, and retried successfully after startup recovery.

Before the fix, `FilesController.download` passed the file source, verifier and HTTP response to one `pipeline`. Any rejection called `FilesService.noteDownloadFailure`, which unconditionally blocked managed storage for managed files. Subsequent unrelated reservations reached the blocked-state guard and returned HTTP 503. Live HTTP tests reproduced this path on client close, TCP reset and broken pipe with a healthy file. The reported interruption during backup is consistent with this mechanism. The actual trigger of the production incident remains unconfirmed.

## Failure handling and diagnostics

| Evidence | Response |
| --- | --- |
| HTTP response closed early with a recognized disconnection and the source settled without a genuine error | Cancel the stream and log `managed_download_interrupted` with `transport_disconnected` at debug level. No storage block or completed audit. |
| File source error or unexplained source closure, including a source-side `ECONNRESET` | Abort delivery and block managed writes with `operation=download reason=source_failure`. A source failure during cancellation still wins. |
| Preflight check cannot establish source integrity | Existing safe HTTP failure and storage block with `source_verification_failed`. |
| Streaming length or SHA-256 mismatch | Abort delivery before the final bytes and block with `integrity_mismatch`. |
| Transfer failure with insufficient evidence of transport cancellation | Block with `unclassified_failure`. |
| Required pre-download audit unavailable | Deny the download before sending file headers or bytes. An isolated audit failure does not assert physical corruption. |
| Completion audit fails | Log a fixed stage code after the server transfer. No automatic retry or claim of durable audit success. |
| Uncertain metadata, upload cleanup, publication or purge | Existing fail-closed checks and durable states apply. The first persistent block gets an operation and reason code. |

The file source is monitored independently of the response pipeline. Cancelling the response destroys the source without injecting the response error, so a pending source I/O or close error can still be observed. The existing preflight checks and response authorization keep their roles. The streaming verifier holds only the final chunk until length and digest agree. Server-side completion and integrity verification are conditions for recording a completed transfer. They cannot establish that a browser saved the bytes.

Transition logs contain fixed operation and reason codes, without file identifiers, paths, accounts, raw errors or secrets. Rejected requests following a block do not repeat the transition event. Existing startup recovery logs `managed_storage_recovered` or `managed_storage_recovery_failed`. Recovery still inventories the root, validates registrations, objects, hashes, journals and the ledger, and checks the existing worker and unresolved-handle guards before clearing a block. No recovery endpoint, online retry or automatic unblock was added.

The other blocking edges cover metadata reads/writes, unexpected admission errors, uncertain handle close, cleanup, lifecycle verification and purge, and unverified resumable transfer/publication. A transient infrastructure fault can leave a charge or operation uncertain, so its existing conservative outcome is retained. Existing invalid-ledger checks also reject admission directly when the ledger cannot be verified. An ordinary upload body interruption with verified cleanup and the resumable disk-full path retain their existing handling.

## RED ? GREEN ? REFACTOR

- **RED.** In `src/files/managed-upload.http.test.ts`, four of 13 new cases passed and nine failed. Three connection interruptions all caused HTTP 503 instead of 201 on an unrelated reservation. The source and uncertain-write cases reproduced missing diagnostics. A late corruption case received all declared bytes before an integrity error was reported. Size, hard links, identity race and start-audit denial characterized existing behavior.
- **GREEN.** All 13 cases passed with separate source/response failure handling, final-chunk verification and transition diagnostics. Concurrent source I/O failure still blocked writes, failed reservation acknowledgement remained charged until recovery, and only the healthy simultaneous download completed its audit.
- **REFACTOR.** Kept finalization in a focused streaming helper and verified start/completion audit isolation. All 13 cases passed again. Running the final three disconnection tests with the baseline runtime files restored in a disposable container reproduced HTTP 503 in all three.

## Validation

| Gate | Evidence |
| --- | --- |
| Targeted HTTP | PASS. 13 cases with real HTTP, a real file descriptor and controlled disconnect/fault timing. |
| TypeScript and production build | PASS locally via `npm run typecheck` and `npm run build`. |
| Dependency consistency and audits | PASS locally via `npm ls --all`, `npm audit --audit-level=low` and `npm audit --omit=dev --audit-level=low`. Zero known vulnerabilities in both audits. |
| Full local unit, HTTP and tooling suite | PASS. `npm test` ran 695 tests with zero failures or skips. |
| Chrome, real CouchDB/Redis, Windows, production image/startup and exact Docker/Compose | The delivered commit's run records each gate and its test totals. The Windows subset and exact-version Docker/Compose jobs repeat cases from the full suites. [Development branch CI](https://github.com/justinwj/portal-bsc/actions/workflows/ci.yml?query=branch%3Acodex%2Fportal-bsc-r1-fixes) |
| Synology live acceptance and checkpoint restore | NOT RUN. These require separate approval. |

Files changed in this session are `src/files/download-transfer.ts`, `src/files/files.controller.ts`, `src/files/files.service.ts`, `src/files/managed-storage.service.ts`, `src/files/managed-upload.http.test.ts` and this report.

## Proposed application-only cutover and rollback

1. Separately approve the cutover and an interrupted-download exercise. Verify the final CI and an immutable Node.js 22 `linux/amd64` image built from the approved commit. Record its full revision, local image ID and archive checksum. Retain the exact 7N-R2 image.
2. Quiesce user traffic, confirm there are no active workers, and use a fresh coherent recovery checkpoint. Include CouchDB databases and configuration, the full managed root including staging and the storage marker, runtime configuration and the prior image. Preserve the earlier protected checkpoint. Its hashes were reportedly verified and its full restore exercise remains pending. Before proceeding, verify the new checkpoint and exercise the restore procedure in isolation with both database and filesystem together.
3. Preserve the existing `portal` project, network, three infrastructure containers, secure Unix-socket ingress, storage UUID and mounts, and zero published host ports. Use the existing protected configuration and ordered Compose file list. Change only the application image reference and run the targeted app replacement described in the [DS920+ application-only guide](session-7j-application-upgrade.md#later-approved-cutover).
4. If review or acceptance fails, quiesce traffic, preserve current journals, audit and logs, and confirm integrity before rollback. This change introduces no record, journal, session or filesystem format changes. The retained 7N-R2 image can use the same coherent state, with the reproduced disconnect defect. Restore only the app image reference and recreate only the app, then rerun health and access checks. If the evidence points to a real storage or persistence failure, keep writes paused and investigate or roll forward after verified reconciliation. Do not restore CouchDB independently, relabel metadata, delete an object or discard a reservation to get a service to start.

## Proposed production acceptance checklist

- Verify startup health and a successful recovery event, unchanged infrastructure/network/mount identities, zero published ports, HTTPS login, account and quota views.
- Use two approved test accounts and disposable data. Upload a small UTF-8 Markdown file, verify the attachment/no-store/nosniff headers and compare SHA-256. Check private, selected-member and anonymous denial rules.
- In the separately approved interruption exercise, begin a sufficiently large disposable managed-file download via normal HTTPS. Confirm bytes are flowing, close that client, and simultaneously have the second account reserve and complete a small upload. Confirm there is no new storage block and no completed-download audit for the interruption. Verify a subsequently completed download has exactly one completed audit and matching SHA-256.
- Pause and resume a disposable multi-file queue, confirm existing lifecycle visibility and reservations, and verify one charge per committed file. Review active workers and audit results before reopening traffic.
- Investigate any block with its first reason and operation. Keep destructive fault injection on disposable infrastructure. Neither NAS was accessed or modified for development.
