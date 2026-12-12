# Session 7M personal dashboard and storage overview

- Starting commit `596f1248d8fb320ed33f6441d998a5622d65004d`
- Final application commit `6074d1d28b891e64cd7a9e446d73c05a44ec21f9`

This report is committed after application verification. The report commit contains documentation only.

## Dashboard and accounting

The authenticated homepage shows personal quota, used and remaining storage, committed bytes, reserved or uncertain bytes, and recycled bytes. Unfinished uploads link to the existing recovery and upload pages. Recent files are sorted by the file record's creation time and limited to eight authorized entries. The view labels file visibility and invSys association when present. The administrator overview adds global storage categories, quota, active approved accounts, pending registrations, and integrity or capacity warnings. Existing settings, file, and upload pages perform the corresponding changes.

The presenters use `collectUsage` for exact integer-byte accounting. The same deduplication and state classification add owner categories and unfinished counts during that pass. Pending and cleanup-pending journals reserve quota until the existing cleanup procedure confirms the aborted state. Recycled files remain their own charged category until purge. Reserved capacity can exceed bytes written to disk. The dashboard describes quota metadata and avoids a filesystem scan. Valid finite positive limits get a bounded progress indicator and a textual percentage. Zero-byte limits display exact remaining capacity and any over-quota state, since division by zero is undefined. Incomplete personal accounting hides usage, remaining capacity, and unfinished counts. Complete global amounts can still be shown if only ownership attribution is incomplete, with a generic attribution warning. Invalid policy values produce an unavailable limit.

## Security and performance

A dashboard request reads one file snapshot, one account snapshot, and one policy document. It rechecks the current account and uses the existing managed file authorization predicate with the request's account snapshot. The existing storage-root check runs at most once for recent files. Recent selection keeps a bounded list, and the app persists required administrator-read audits before rendering any of its entries. If auditing fails, the dashboard withholds the entire recent list. The administrator dashboard also withholds legacy nonpublic files owned by another account. Ordinary Files and download routes retain their existing policy. Warnings contain no file identifiers or titles. A `private, no-store` response keeps the personalized content out of HTTP caches.

The Windows HTTP benchmark used 12,001 synthetic file records and 403 accounts. The corrected application took 155.9 ms and returned 5,596 bytes of HTML. It made one file-list read and one account-list read, with the guard making the only single-account lookup. The dataset uses the test database substitute and real HTTP. Exact totals require a metadata snapshot, so measure database transfer and render latency separately during a controlled live review.

## TDD and verification

- RED. Six new quota and HTTP tests failed on the prior implementation. They covered owner category totals, authorization and audits, quota edge cases, incomplete metadata, and the large ledger. Chrome reproduced horizontal overflow at 768 px. Four existing Chrome upload regressions passed.
- GREEN. All 159 focused HTTP and ledger tests and all five Chrome tests passed after implementation. The complete local run caught the earlier dashboard contract for the administrator link label. Restoring **Manage users** made both role-specific navigation tests and the full 672-test local suite pass.
- REFACTOR. The size presenter shares exact accounting, the app shares the existing ACL predicate, and Chrome tests share the browser harness. Chrome verified no horizontal overflow at 1,440, 768, 390, and 320 px, accessible usage indicators, and Tab and Enter navigation to Pending uploads. A non-root Linux test with disposable CouchDB and Redis verified real dashboard refreshes after cancellation, publication, and recycling across a restarted application.
- Clean dependency install, typecheck, production build, and dependency consistency checks passed. Full, production-only, and packaged npm audits reported zero known vulnerabilities. The verified local production image was Linux amd64 with Node.js 22.24.0 and the full application revision label.

GitHub Actions passed **1,304 test executions**, with zero failures, cancellations, or skips on the final application commit.

| Suite | Passed |
| --- | ---: |
| Linux unit and HTTP | 672 |
| Real Chrome dashboard and upload queue | 5 |
| Real CouchDB and Redis | 103 |
| Windows tooling | 112 |
| Windows managed uploads, filesystem, sharing, and formats | 321 |
| Docker 24.0.2 compatibility | 13 |
| Compose 2.20.1 compatibility | 11 |
| Production image, startup, and persistence | 67 |

On the same 12,001-record fixture, GitHub Actions measured 157.9 ms on Linux and 271.6 ms on Windows. These are individual HTTP benchmark runs. [Final application workflow](https://github.com/justinwj/portal-bsc/actions/runs/48964688289)

## Compatibility and acceptance

The application change adds presentation and in-memory aggregation. It requires no database schema or index changes and preserves upload journals, ACLs, and storage accounting. A rollback to the starting 7L-R3 commit restores the prior homepage and retains the same database and managed storage. Preconditions documented for downgrades past earlier upload and ACL formats still apply.

During separately approved acceptance, compare a member and administrator view with current Capacity and quotas data. Use disposable uploads to verify Pending uploads and a refresh after cancellation, publication, and recycling. Check the recent-file permissions and required administrator audits using a private file and an explicitly shared file. Check dashboard latency and keyboard navigation on the actual private-network deployment. Both NAS systems remained untouched.

## Exact changed files

- `.github/workflows/ci.yml`
- `public/css/styles.css`
- `src/app.controller.ts`
- `src/app.module.ts`
- `src/common/quota-policy.test.ts`
- `src/common/quota-policy.ts`
- `src/dashboard.service.ts`
- `src/files/files.service.ts`
- `src/files/managed-storage.service.ts`
- `src/files/managed-upload.http.test.ts`
- `test/browser/chrome.cjs`
- `test/browser/dashboard.test.cjs`
- `test/browser/upload-queue.test.cjs`
- `test/integration/managed-uploads.test.ts`
- `views/dashboard.hbs`
- `views/partials/dashboard-storage.hbs`
- `docs/development-session-7m.md`
