# Session 7N transfer-aware authentication

- Starting commit `fc3c970ed4d010ef4ee3bc5c21d6de063357246d`
- Final application commit `9ab4a5dbc6b3b178297849451183ac616630b62e`

The verification report follows the application commit as a documentation-only change.

## Cause and session rules

The previous app used a non-rolling 60-minute Express cookie. A successful chunk did not modify the session or send a new cookie. The Redis store could then extend the key TTL on a routine touch while keeping the serialized cookie expiry unchanged. Upload checks reloaded that serialized expiry. Either the browser dropping its cookie or the worker encountering the older saved deadline could interrupt a progressing queue. This explains the reported symptoms from the code path. The production session and logs were left untouched. [Express session middleware](https://expressjs.com/en/resources/middleware/session/), [connect-redis session store](https://github.com/tj/connect-redis).

| Event | Effect |
| --- | --- |
| Sign-in and ordinary requests | The normal cookie remains 60 minutes. Browsing, session-context reads, status polling and other routine requests do not roll the deadline. |
| New durable chunk | The server verifies session and ownership, writes and verifies the chunk, and persists the higher offset. With at most 45 minutes remaining, it sets a new 60-minute deadline. New bytes also replenish preparation credit and end an extended preparation window. |
| Local hashing or a bounded operation | A CSRF-protected preparation can set a deadline up to 120 minutes away. A login has one such grant until the server confirms new bytes or a new nonempty publication. The queue requests it before hashing files of at least 1 GiB or when fewer than 30 minutes remain. The app can also use this grant before final validation or an original-protocol upload with a verified reservation. |
| Duplicate chunk, failed validation or status request | A replay or rejection earns no progress renewal or new preparation credit. An already granted preparation window can remain until its deadline. |
| Publication, pause or explicit queue stop | Newly published nonempty files return the deadline to 60 minutes. The queue attempts to end its preparation when leaving the active action. Ending can shorten a deadline and cannot extend it or replenish preparation credit. |
| Disconnect, crash or inactivity | There is no background heartbeat. The last authoritative deadline governs expiration, up to 60 minutes from qualifying progress or 120 minutes from the last bounded preparation. The browser cannot keep renewing an idle session. |

On renewal, the application persists the serialized cookie deadline and Redis expiry together. A compare-and-set rejects concurrent stale writes and cannot recreate a key deleted by logout. Express continues signing and emitting the original session identifier with its existing Secure, HttpOnly and SameSite protections. A renewal is delivered with the response. If that response is lost or the browser drops the prior cookie while an operation is still running, fresh sign-in and reconciliation are available. Redis requests do not use unconditional touch to advance an active record. Existing worker limits still apply. Chunk workers have a 20-minute overall cap and a 60-second request timeout. Finalization has a 60-minute overall cap. [Redis SET expiry options](https://redis.io/docs/latest/commands/set/).

## Recovery and authorization

After an authentication or CSRF failure the queue stops and keeps its reservation IDs, offsets and file digests. Sign in as the original account in a separate tab and return to the queue. Starting or resuming reads the current account and CSRF context through an authenticated, same-origin and non-cacheable request. If the page was reloaded, reselect the original files. The queue verifies the pending file's SHA-256, reads the server offset, and resumes that reservation. The queue keeps session and CSRF data in memory. It does not cancel upon expiry.

The server checks the live session, account status and current session version before durable acceptance and publication. A fresh login by the original owner can operate on a resumable journal after revocation of the old login. The journal's historical session version and ACL metadata remain intact. A different account cannot adopt or cancel the journal. Logout removes the Redis key. A late response cannot restore authorization after that deletion. Existing quota, digest, journal, worker and cancellation safeguards still apply.

## Downloads

A download that passed authentication, authorization and the existing audit check at initiation may finish after the session expires or the account is revoked. It does not renew the login. Every new request requires current authorization. The existing route does not implement byte ranges, so an authorized retry starts from byte zero, including a retry with a Range header. A request made using an expired or revoked session is denied.

## TDD and verification

- RED. Four new cases failed in the 155-test managed-upload HTTP suite. They covered advancing chunks over several session windows, bounded preparation, return to ordinary expiry, and fresh-login recovery. The download behavior test passed as a characterization. The Chrome recovery test failed because the prior queue did not prepare authentication.
- GREEN. Controlled clocks exercised four queue items across 228 simulated minutes and verified that a repeated chunk did not renew authentication. Chrome rejected a different account, refreshed stale CSRF, and completed the existing reservation from the last durable offset. The real Redis/CouchDB checks verified identical response cookie and stored deadlines, actual Redis expiry time, and failure of a stale save after logout.
- REFACTOR. Expiration enforcement stays at the Portal session-store boundary. The full regression exposed an initial guard-level check that rejected fixture sessions with no configured expiry. Restoring the existing guard contract preserved the account and quota tests, and the Portal store retained the deadline check.
- The local suite passed 678 tests, all six Chrome cases and both targeted non-root Linux tests against disposable CouchDB and Redis. The follow-up original-protocol test reproduced missing preparation credit after publication and passed after the verified published byte count defined completion. Typecheck, production build, Linux amd64 production Docker build, and dependency consistency passed. Full, production-only and packaged audits reported zero known vulnerabilities. The image used Node.js 22.24.0 and included the full revision label.

GitHub Actions passed **1,318 test executions** on the final application commit with zero failures, cancellations or skips.

| Suite | Passed |
| --- | ---: |
| Linux unit and HTTP | 678 |
| Real Chrome dashboard and upload queue | 6 |
| Real CouchDB and Redis | 104 |
| Windows tooling | 112 |
| Windows managed uploads, filesystem, sharing and formats | 327 |
| Docker 24.0.2 compatibility | 13 |
| Compose 2.20.1 compatibility | 11 |
| Production image, startup and persistence | 67 |

[Final application workflow](https://github.com/justinwj/portal-bsc/actions/runs/49028318120)

## Compatibility and live acceptance

The change adds optional ephemeral fields to existing Redis session records. It uses the existing session key format and file journal schema. Rolling back to 7M restores its original non-renewing behavior. Existing valid Redis records and resumable journals remain readable. A preparation deadline already issued may remain valid until its existing bound, and 7M will not add a new preparation grant. The documented downgrade boundaries for earlier ACL and storage versions remain in effect.

In a separately approved deployment, start with disposable small files, then use a queue that crosses normal expiry. Check the active session's browser and Redis deadlines, pause and reauthenticate a pending item, and verify its saved offset and integrity. Exercise logout and administrator revocation on a disposable account and check both already-running and new download requests. A preflight requiring longer than the bounded window can require sign-in and another verification. Verify timing on the actual filesystem and network with representative input. Neither NAS was accessed or modified.
