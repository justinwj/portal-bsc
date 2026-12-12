# Session 7J-A resumable uploads

Starting commit: `2c84a753cb07e8bfff880ad3079ac46dc446182f`. This is a development change. NAS validation and deployment are separate.

## User and administrator controls

On Upload a file, select **Use resumable upload**, or choose a file of at least 1 decimal GB to use it automatically. Wait for the current chunk to finish when pausing. After sign-in or a browser interruption, select the same unchanged file and form values in the same browser profile, then submit again. The browser retains the reservation key locally. Cancelling from the form requires confirmation and an idle transfer. An account administrator can set an individual maximum in Capacity and storage policy. Use `inherit`, a decimal GB value, or `unlimited`. Total per-user quota, global quota, free disk space, and safe byte addressing continue to apply. Lowered limits retain and charge the pending reservation until it can continue or the owner cancels it.

Files remain classified `not-scanned`. Portal never extracts, renders, or executes submitted engineering files. Synology Antivirus Essential excludes files larger than 2,048 MB. PIX4Dmatic documents GeoTIFF and point-cloud outputs. TIFF and BigTIFF headers are checked. LAS, LAZ and ZIP64 admission checks bounded structural metadata without decoding points or decompressing archive entries. ZIP remains limited to a single volume, 10,000 entries, 8 MiB central directory, 16 MiB metadata inspection, Stored and Deflate, maximum declared expansion of 1 TB and 1000? per entry. Encrypted and inconsistent archives are rejected.

- [Synology Antivirus Essential specifications](https://www.synology.com/en-ca/dsm/7.4/software_spec/antivirus_essential)
- [PIX4Dmatic outputs](https://support.pix4d.com/hc/en-us/articles/360044950312)
- [ASPRS LAS 1.4 R15](https://www.asprs.org/wp-content/uploads/2021/04/LAS_latest.pdf)
- [PKWARE ZIP APPNOTE](https://support.pkware.com/pkzip/appnote)

## Protocol and recovery

`chunks-v1` is explicit on the intent and persisted as a versioned journal. The legacy raw-content path and v1/v2 ACL interpretation remain supported. The chunk size defaults to 32 MiB and accepts explicit application environment values between 16 and 64 MiB. The reservation pins its chunk size and exact total. The browser computes incremental SHA-256 with the same-origin Noble module. The API verifies each chunk and a full expected SHA-256 before publication. Raw chunks stream directly into one exclusively created staging inode, with one accepted offset update after each data sync. An already accepted retry compares the bytes at the offset. Partial or failed request bytes are never published.

One transfer per owner and two globally share the existing app worker capacity. Only canonical chunk PUT routes have a separate 120-per-minute IP bucket. Other routes keep the existing limiter. The production-proposal Unix proxy already streams request bodies, has a 1 GB body ceiling, a 60-second client idle timeout, and a one-hour proxy read timeout. No proxy or Compose changes are needed for this stage. Finalization rereads the assembled file, and takes an authenticated completion request. A new session with the same unrevised account can resume. An owner security-version change invalidates the old reservation for upload, and an eligible fresh login can cancel it. Pending reservations do not expire automatically, and stay charged. The owner can pause and cancel, subject to current account authorization.

Restart trusts only CouchDB's acknowledged prefix and the recorded filesystem identity. It discards an unacknowledged tail on the same verified inode. A prepared publication can safely return a verified hard-link alias to staging so a later authorized completion can retry. Unknown/replaced objects or a crash during initial creation before the inode identity is captured fail closed for review. Cache, app startup, and remote connections have distinct timing effects. Recovery of committed objects still uses the existing full startup hash check. Large-file publish and first download are disk-throughput dependent. A 200 GB or 250 GB full-path throughput measurement and browser/WAN acceptance remain required on a separately authorized representative system.

## Downgrade

An old app understands prior ACL records. It does not understand an active chunk journal and can clean unfinished data as an abandoned legacy upload. Preserve the original image and take a coherent checkpoint before rollout. Once any chunk journal is created, require a compatible roll-forward unless an operator independently proves downgrade eligibility. Do not remove journal metadata to force downgrade. Keep CouchDB including pending journals, the staging/object directories, the storage registration and marker, and the original app image as a coherent backup generation.
