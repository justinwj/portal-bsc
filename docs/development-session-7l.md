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
