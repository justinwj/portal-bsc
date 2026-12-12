# Session 7L multi-file upload queue

Starting commit `c7573732048a7da3ae4d2b1630073c43e7f33c1a`.

## Use and recovery

On Upload a file, select one or several files, then use **+** next to File to append more. Review the title, description, project and visibility for each file. All members remains the default. Select **Start queue**. Only the current item reserves capacity. The queue remains visible and offers links to completed files. Removing unstarted items and clearing completed or cancelled rows changes the local list. Cancelling a pending item requires a server-confirmed disposition.

**Pause after current chunk** lets the current request finish. During local hashing it stops at a block boundary, and during a pending finalization it lets the response settle before proceeding. An error pauses progression. Resume explicitly to check the existing reservation, including after HTTP 429, sign-in or a disconnected browser. The client reconciles a lost intent with its original UUID and reconciles other lost acknowledgements with server status. It starts the next item only after verified completion. The previous Single-file upload form remains available for existing single-file attempts.

A per-account browser record stores file descriptors, entered metadata, per-item UUIDs, reservation IDs, expected SHA-256 values, acknowledgement counters and disposition. It contains no file data, session cookies, CSRF token or credentials. Treat saved filenames and metadata as private within the browser profile. After reload, reselect each file by row. Pending items compare the entire reselected file with the saved digest. Unstarted items have no previous uploaded bytes and verify the selected file before the first intent. Equal filenames, sizes and modification timestamps do not share an idempotency key. Clearing storage in this browser loses local resume identities, and a pending reservation may still exist on the server. The browser does not transfer files while the page is closed.

## Design and compatibility

The queue uses existing chunks-v1 intent, status, chunk, complete and cancel operations. A full SHA-256 is computed locally with the existing authenticated same-origin module before reserving. This costs a sequential local read, but permits exact identity verification after reconnect. Local hashing uses 4 MiB blocks and progress is reported separately from acknowledged upload bytes. Network processing buffers at most one configured 16 to 64 MiB chunk plus bounded client overhead. The existing worker limit and storage quotas continue to apply. Metadata locks once an outcome can exist on the server. Changed data or a mismatched acknowledgement stops the client.

An available browser Web Lock coordinates active queue work across tabs. A saved-state comparison rejects stale metadata writes. Server-side idempotency and per-owner worker limit remain the authoritative safeguards in every browser. If a cancellation follows a lost intent receipt, the queue checks the deterministic owner/key reservation ID and never creates a new intent to cancel it.

The existing CouchDB schema, ACLs, SHA-256 integrity checks, ZIP validation, audit outbox, storage paths, and deployment configuration remain unchanged. An application-only rollback to 7K can read committed and pending journals. The 7L queue UI and its browser state are available again after a compatible roll-forward. Reconcile an outstanding reservation before starting a replacement upload with a new key. Prior pre-7J and ACL-v2 downgrade boundaries remain applicable. The NAS systems were untouched.

## TDD and verification

- **RED:** Nine existing browser tests passed and eight added queue requirements failed before the controller and multi-file markup existed.
- **GREEN:** The acceptance tests verified 2, 10 and 100 additions, unique identities, per-item metadata, ordered completion without page navigation, pausing, exact reselection, reconciliation and cancellation.
- **REFACTOR and hardening:** The transfer controller is separate from DOM rendering. Added tests for a lost accepted chunk, revoked session, cancelling a lost intent, and a stale tab. A headless Chrome smoke test on a disposable localhost fixture exercised the real page, the + control, a multiple-file picker, SHA-256 imports under CSP, form metadata, request order and completion links with the queue page still open. The fixture used synthetic data and stub endpoints.
- The real-service integration uses the same queue controller and genuine generated ZIP64 bytes against existing HTTP routes, CouchDB and Redis. It verifies just-in-time reservations, different project/visibility metadata on matching file descriptors, and separate global and per-user quota denials before completing the second file.

The implementation commit is `4f206152ea6ca9cdc8e846ec0caf3b471bab3b80`. Its local regression run passed 638 tests, including 20 browser tests. TypeScript typecheck, the production build, and `npm ls --all` passed. There were zero known vulnerabilities in the full and production dependency audits and in the production-only dependency audit inside the locally built Node.js 22.24.0 Linux amd64 image.

GitHub Actions recorded 638 Linux unit and HTTP tests, 102 real CouchDB and Redis integration tests, 400 Windows tests, 13 Docker 24.0.2 tests, and 11 Compose 2.20.1 tests, with no failures, cancellations or skips in these suites. The real-service job passed the new ZIP64 queue and quota test. The workflow also runs production Compose startup and persistence checks. [Implementation workflow](https://github.com/justinwj/portal-bsc/actions/runs/48947023217).

Browser testing on the actual private WAN and a long engineering-scale queue remains production acceptance work.

## 7L-R1 cancellation recovery

Starting commit `0673b21ced145604ca5fa2ab06bbbe7bb990b840`.

When a pending item has no acknowledged reservation ID, **Cancel upload** checks its deterministic owner/key ID. The server derives the ID from the authenticated account and saved key before checking for absence. That prevents an account switch or an unrelated upload ID from producing a confirmation. The server checks for absence after any reservation admission already being processed has settled. An application response with HTTP 404 and the explicit `UPLOAD_RESERVATION_ABSENT` code allows the item to be cancelled locally and cleared, including after a reload without reselecting the file. No new reservation, cancellation request, cleanup operation, or quota change is issued in that case.

An existing reservation follows the existing cancellation and reconciliation path. Network failures, authentication or permission errors, rate limits, service failures, unrelated 404 responses, and a missing previously acknowledged reservation leave the item pending. Sign in again as the queue owner when needed, then retry cancellation to reconcile the existing identity.

The initial RED run passed 165 of 167 targeted tests. The two failures showed an absent reservation staying pending and a different account receiving an ambiguous 404. Those tests passed in GREEN. A second RED test reproduced a premature 404 while the reservation write was in progress. Reusing the existing storage coordination for the absence check brought the browser and managed-upload HTTP suites to 168 passing tests. A follow-up RED test showed that an older server's generic upload 404 could be mistaken for confirmation. The explicit absence code makes that response remain pending. The final check verifies that the requested ID comes from the authenticated account and key before revealing whether a reservation exists. The final browser and managed-upload HTTP suites passed all 169 tests. A localhost Chrome fixture verified cancellation and removal after a reload without reselecting the file. Typecheck, the production build and dependency consistency checks passed. The full and production npm audits reported zero known vulnerabilities.

The correction preserves existing queue records, upload journals, quotas, file permissions and ZIP64 validation. Rolling back to 7L restores its original missing-reservation cancellation behavior. Existing cancellation dispositions and persisted queue items remain readable in both versions. No NAS changes were made.

## 7L-R2 completed-file links

Starting commit `a006076736398b19dd563a8c4193b126465ec20f`.

**Open completed file in new tab** opens the file separately and keeps the upload page running. Each completed row keeps its link after later files complete and across reloads until the user clears that row. Manual reloads or other navigation still require file reselection before resuming. The change uses a standard link with `target="_blank"` and `rel="noopener noreferrer"`. Upload and storage behavior are unchanged.

The RED Chrome run reproduced the production navigation defect with a second upload in progress. It passed the two recovery cases and failed the completed-link case because Chrome changed the original tab to the file URL. All three browser tests passed after the template change. The localhost fixture checks per-chunk SHA-256, full-file SHA-256 and file identity while verifying separate tabs, continued queue processing, link persistence, manual reload and a lost chunk response. It uses the actual page and browser scripts with disposable HTTP fixture endpoints. Existing CI separately exercises the real CouchDB and Redis services.

The Linux CI job runs the Chrome suite. To run it locally with Chrome installed, use `node --test --test-reporter=tap test/browser/upload-queue.test.cjs`. Set `PORTAL_TEST_CHROME` to the browser executable if Chrome is installed outside the standard location. A rollback to 7L-R1 restores the original same-tab link behavior without changing any browser queue records or upload journals.

## 7L-R3 authoritative cancellation and lost queue recovery

Starting commit `d59d72c812eb0c52e744f97ec0c1deb6da26c6c2`.

### Using cancellation and recovery

- **Remove unstarted file** clears a local entry without reserving storage. **Cancel upload** waits for the active operation when necessary, then reconciles and cancels the unfinished server reservation. The queue stops at that item. Use Start or Resume to continue with later files.
- **Clear completed item** removes only the browser entry. Manage a published file from its Portal file page using the existing Recycle Bin. If publication finishes while cancellation is requested, the queue keeps the completed link.
- **Pending uploads** opens separately from the queue. It reads the current account's server reservations and works without browser queue storage or the original file. An active worker must finish before cancellation can proceed from this page. A cleanup-pending reservation remains charged and can be retried. A quarantined reservation requires storage recovery.
- **Cancelled ? storage released** follows authoritative server confirmation. Confirmed absence of a never-created reservation is reported separately. Interrupted responses and authorization or rate-limit failures preserve the existing identity for reconciliation. Navigation, reload and disconnection remain resumable.

### Storage and compatibility

Cancellation shares the existing storage coordination with chunk admission and publication. The server verifies the authenticated account and live session, checks for an active worker, and refuses cancellation once the upload has been published. Existing cleanup persists `cleanup-pending` before deletion, verifies file identity and links, synchronizes affected directories, checks for remaining aliases, and durably saves `aborted`. Personal and global quota then exclude the reservation. The aborted journal is retained and an idempotent retry verifies physical absence before confirming success. An uncertain handle close keeps storage blocked until restart recovery verifies it.

The recovery page uses an additive, partial CouchDB index scoped to unfinished records. The query requires the account and storage UUID, reads at most 17 results, and displays up to 16. Existing admission allows at most two pending reservations per owner and sixteen globally. No file, user, quota, session, ACL or upload-journal format is migrated. The managed app provisions the index when enabled. A rollback to 7L-R2 understands the same journals and queue entries, and leaves the unused index in place. Its queue requires pausing before cancellation and it has no server-side Pending uploads page. Previously documented rollback boundaries for earlier releases still apply. [CouchDB query and index reference](https://docs.couchdb.org/en/stable/api/database/find.html).

### TDD and verification

- **RED:** Chrome reproduced the disabled Cancel button during an active chunk. The browser-controller and HTTP runs failed six new cases covering unavailable owner recovery, misleading success for an aborted journal with unexpected bytes, and cancellation during finalization or cleanup. Later fault fixtures showed that cancellation could report success with a quarantine alias still present or after an uncertain original-protocol handle close. A chunk handle close failure could also be bypassed by in-process recovery.
- **GREEN and REFACTOR:** The queue now schedules cancellation at the current chunk boundary. The server reuses the existing cleanup journal and lock, verifies remaining aliases before marking the journal aborted, and provides authenticated, bounded recovery. The final targeted run passed 184 browser-controller and HTTP tests and all four real Chrome tests. It covered active-worker conflict, completion races, lost and failed DELETE acknowledgements, original-protocol reservations, and quota retention during cleanup failure. The real-service regression exercises orphan recovery after an app restart with a new Redis login.

### Files changed

- `public/js/queue-view.js`, `public/js/upload-queue.js`, `public/js/uploads.js`
- `src/common/couchdb.service.ts`, `src/common/quota-policy.ts`
- `src/files/managed-storage.service.ts`, `src/files/uploads.controller.ts`
- `views/pending-uploads.hbs`, `views/uploads.hbs`
- `src/files/managed-upload.http.test.ts`, `test/browser/upload-queue.test.cjs`, `test/integration/managed-uploads.test.ts`, `test/tooling/upload-browser.test.cjs`
- `docs/development-session-7l.md`
