# Session 7J development release and DS920+ proposal

Use the [large-upload design and user instructions](development-session-7j-a.md), [invSys design](development-session-7j-b.md), and [Recycle Bin design](development-session-7j-c.md) for operator training. The feature commits are independently reviewable. CI and local verification use disposable data. NAS transfer, installation and validation require separate authorization.

## Prepare and preserve

- Confirm the actual current application image and data compatibility before selecting the release. Capture the existing Docker project and network IDs, Unix-socket/Tailscale route, infrastructure container IDs, bind mounts, storage UUID and matching marker, and zero published host ports. Keep the existing CouchDB, Redis and Nginx services. Preserve protected runtime configuration. Do not apply historical TCP port-publishing definitions.
- Tell members the current All members default still applies. Review the per-user total quota, individual maximum-file override, global limit, reserve headroom and real disk capacity before allowing a 200 GB transfer. Check the root is controlled by the application, payload and state directories share one filesystem, and sufficient free and backup space are available. No sample quotas or retention defaults are applied to populated settings.
- Quiesce traffic, drain current writes and stop only app gracefully. Capture a coherent CouchDB backup including effective authentication/configuration, all Portal databases, uploads, grants, accounts, usage, pending offsets, lifecycle tombstones and audit outboxes. Capture the full managed root including staging, objects, quarantine and marker, protective permissions and filesystem identity information. Retain the exact prior app image and protected deployment configuration. Confirm backup generations, checksums and a verified isolated restore method before cutover.
- An app-only backup must use the operator?s verified CouchDB-consistent backup method. A live raw database copy is inadequate. If consistency requires stopping infrastructure, obtain independent approval. Restore exercises must account for inode changes on a replacement filesystem. Do not substitute a UUID or manually relabel an unknown object to get the app to start. Hold writable service until an inode-changing restore is independently reconciled. Avoid partial database-only restores or removing staged data because it appears incomplete.

## Later approved cutover

Verify an approved local image's full source label, platform, immutable ID and saved archive checksum before import. Set only the app image reference in the authoritative protected Compose configuration. Compare normalized configuration privately. Target only `app` using the current project and file list:

```sh
portal_compose config --quiet
portal_compose up -d --no-deps --force-recreate --pull never app
```

Here `portal_compose` means the operator?s existing `docker compose -p portal` invocation with its current protected environment and ordered file arguments. Do not create another project or network. Confirm health and unchanged service/container and network IDs, mount identities and empty PortBindings.

## Acceptance

- Before new writes, verify secure browser login and API authentication, persisted policy confirmation, account and audit access, legacy private and selected-member sharing, and successful integrity-checked download. Confirm the app?s health endpoint returns valid JSON and the original HTTPS socket route is the only ingress.
- Verify resumable upload with a non-sensitive exact-size sample through the actual browser and private route. Pause and resume, interrupt service, reauthenticate, retry, and check identical final SHA-256 and a single quota charge. Test 200 GB and 250 GB throughput and bounded memory, plus disk reserve, out-of-space behavior, remote WAN reconnects, and final hash duration on representative HDD storage before opening engineering-size writes. A 32 MiB backend integration test and 200 GB arithmetic test do not establish DS920+ throughput.
- Confirm invSys is available from navigation. Test new uploads and existing owner assignment, default all-member visibility, restricted access from a second account, project details, and standard download.
- Recycle a non-sensitive file. Verify owner/recipient denial, retained allocation and metadata, and restore under current grants. Confirm purge on a disposable test object only, exact quota release, audit history, and app-only restart consistency. Confirm there is no background purge.
- Record live results, maintain the backup, and reopen user traffic only after acceptance. Never add a host port or expose uploads publicly to recover service.

## Rollback and recovery

The first durable chunk journal makes the old application's startup cleanup unsafe. Lifecycle writes introduce states the old app does not support, and project metadata requires the new app to render it. Do not downgrade after new protocol, project or lifecycle writes. The earlier `owner-acl-v2` boundary independently forbids downgrade to a v1-only image after the first v2 write. On a production failure, stop only app and preserve CouchDB, upload and purge state, files and controls. Reproduce recovery in isolation, then use a verified compatible image against the coherent live state. Any restoration of an earlier checkpoint requires separate approval and preservation and reconciliation of post-checkpoint changes.
