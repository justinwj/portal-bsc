# Session 7J-C Recycle Bin

Starting commit: `043f76293d60d19f507b74d5d9517023b1edaa7f`.

From a managed file?s details, the owner can confirm **Move to Recycle Bin**. New listing, detail, sharing and download requests stop seeing the object when the recycle revision is persisted. Already authorized streams may finish. The owner can restore from **Recycle Bin** or separately confirm **Permanently delete file**. Administrator role does not confer access to someone else?s bin. Recycled and pending-purge bytes remain charged and are listed separately under Capacity and quotas. Unmanaged legacy NAS files remain outside these operations.

Administrators can set the manual review period in Recycle Bin. It defaults to 30 days. No scheduled task purges files. An inactive owner cannot mutate the bin. Recovery of a closed account?s files requires a separately reviewed owner/account policy decision.

## Durable states

- `recycled`: Existing object stays in place. The file document retains its identity, hash, grant snapshots and audit outbox. Restore verifies the inode, exact size and SHA-256 before returning the same document and bytes to committed state. Revoked owner or recipient versions remain revoked.
- `purging`: The owner?s intent, expected inode, size, hash and audit-event identity are persisted before any unlink. Directory aliases and unknown, conflicting or replaced objects fail closed. App startup resumes only a durable intent. Missing bytes are accepted as the completed physical step only for such an intent.
- `purged`: The object directory is synced before durable disposition and quota release. A nonservable tombstone preserves the file ID, integrity information and audit history. Audit replay keeps stable IDs. The tombstone remains subject to the retained-journal count limits.

RED: two HTTP cases failed on missing routes. Subsequent coverage verifies owner and administrator separation, confirmation, replace-object denial, retention configuration, revoked grants after restore, charged bytes after simulated failure, replay of durable purge intent with real CouchDB/Redis, and audit retention. The HTTP fault hook interrupts after unlink, before directory sync. The real-service restart fixture interrupts after the durable intent, before unlink.

Pre-7J versions cannot process the new upload lifecycle states. Do not run them against a populated 7J installation after a lifecycle write. Use compatible roll-forward and retain all original state.
