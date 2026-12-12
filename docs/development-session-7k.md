# Session 7K development and architecture

Starting source `27d3bd2bce173f0166e1d9a56cba9f0b9bac6dd7`.

## 7K-A architecture

The old generic validator loads the complete central directory, retains an entry object plus filename map per member, and issues individually awaited reads for local metadata. Office has an independent family validator. 3MF, KMZ and USDZ also use small package inspection results. Their acceptance budgets will stay unchanged.

- **External sort / disk-backed index.** Spill normalized names and offsets, sort bounded runs and merge. This supports larger metadata sets but introduces extra seeks, temporary storage and crash cleanup. An HDD-based NAS is a poor fit for unnecessary additional metadata I/O. A disk-backed database additionally requires a suitable runtime/library and resource controls.
- **Bounded buffered reads and compact in-memory indexing.** Use two independent read windows, validate local records while walking the central directory, retain normalized UTF-8 paths in capped byte slabs and ranges in typed arrays, then sort compact indexes. Use cooperative checkpoints in parser and sort loops. This keeps full name equality and directory-prefix checks without a temporary file or a per-entry object graph.

The second design is selected. The first candidate budgets are 512 MiB central directory, 768 MiB logical metadata, 1,536 MiB physical bytes, 2.5 million reads, 192 MiB allocated normalized-name slabs, and 180 seconds. The existing 1,024-byte name cap and ZIP field widths bound individual extras and comments. Use the existing two-upload-worker limit. Keep Storage, permissions, CouchDB schemas, full-file digest verification and durable publication unchanged. Test the proposed caps and deployment feasibility before any release decision.

## 7K-B implementation and TDD

- **RED.** Two baseline cases passed and five failed. Tests rejected valid 10,001-, 65,535- and 65,536-entry ZIP64s, a 9.46 MB central directory, and the bounded-read assertion. On Windows the old parser at 1,000 entries used 2,004 reads and a 142,000-byte maximum request. At 10,000 it used 20,004 reads and a 1,420,000-byte maximum request. Sampled heap grew from 116,121,272 to 173,195,968 bytes during the 10,000-entry run. This includes the instrumented Node/TypeScript runtime and transient allocations. The maximum old entry count prevented an equivalent million-entry memory run. A later RED case showed nonzero local ZIP sizes could contradict an otherwise valid data descriptor.
- **GREEN.** The generic ZIP upload path now uses a 256 KiB central window and a separate 64 KiB local window. Large payloads and widely separated local headers use small positional reads. Two numeric arrays track local ranges. Contiguous central order needs no range sort. Reordered directories sort a compact index and check an exact partition of the local-record region. The path index uses exact normalized UTF-8 bytes, with a reserved delimiter so sorting places a file immediately before any descendants. It checks duplicate aliases and implicit directory conflicts. A local descriptor can use zero placeholders or the authoritative values.
- **REFACTOR.** Central and local windows share one physical read budget. Ordinary entries avoid ZIP64 extra-field and temporary size-array allocations. Small package families retain the shared structural rules and their original caps. Generic ZIP returns inspection counters without keeping entry objects. Parser and incremental sort loops yield periodically. The 180-second deadline and upload-provided cancellation signal are checked at read and yield boundaries. A pending filesystem read can delay observation of cancellation until it returns.
- A local regression caught a changed upload-page disclosure. The established extraction and antivirus wording was restored and the existing assertion kept. The real-service case uploads a 10,001-entry ZIP through both protocols, verifies the exact object and its one byte charge, and keeps a rejected finalization private and charged until an explicit cancellation verifies staging cleanup. A real HTTP shutdown test interrupts a directory read, drains the inspection, and preserves the acknowledged resumable journal.

## Resource budgets

| Limit | Generic project ZIP |
| --- | --- |
| Members | 1,000,000 |
| Central directory | 512 MiB |
| Logical metadata | 768 MiB including central directory and inspected local data structures |
| Physical I/O | 1,536 MiB and 2,500,000 reads including read-ahead and retries |
| Individual fields | 1,024 stored filename bytes, 65,535 bytes per extra field region or comment from the ZIP length fields |
| Normalized paths | 192 MiB allocated slab cap, roughly 200 normalized bytes per entry at one million subject to slab boundaries |
| Numeric and sort buffers | 23 bytes per entry for ranges and paths, two 4-byte index arrays per sort, plus fixed read windows |
| Work per validator | 180-second cooperative deadline |
| Simultaneous inspections | Existing two active upload workers globally and one per owner |
| Temporary index disk | Zero |

Per-job parser-owned buffer allocations are bounded to roughly 230 MiB even allowing both sorts' allocations to coexist before garbage collection. That figure excludes the Node runtime and transient heap. The declared expansion ceiling stays at 1,000,000,000,000 bytes and the per-member ratio at 1,000:1. ZIP64 metadata must agree with classic fields unless the classic value is a valid placeholder. Members remain opaque. Signature, field, topology and range validation does not establish malware status or verify decompressed contents.

## 7K-C real-file stress verification

Ran the opt-in benchmark inside the existing Docker builder with Node v22.24.0, two CPU equivalents and a 768 MiB memory limit. Host CPU was an Intel Core Ultra 7 270K Plus. Fixtures used 96-byte names and actual empty Stored members. No virtual or sparse data substituted for these runs. The million-entry file was 268,000,098 bytes, with a 142,000,000-byte central directory. The generated files and temporary workspace were removed after every run.

| Actual entries and order | Validation | Sampled peak RSS | Sampled peak heap | Physical reads | Physical bytes | Peak event-loop delay |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100,000 normal | 0.190 s | 111.7 MiB | 28.2 MiB | 273 | 28,439,117 | 11.84 ms |
| 500,000 normal | 0.824 s | 163.3 MiB | 26.0 MiB | 1,356 | 142,064,193 | 11.30 ms |
| 999,999 normal | 1.657 s | 221.8 MiB | 26.1 MiB | 2,710 | 284,062,573 | 11.41 ms |
| 1,000,000 normal | 1.535 s | 223.2 MiB | 26.1 MiB | 2,710 | 284,062,841 | 11.82 ms |
| 1,000,000 reversed | 2.545 s | 234.0 MiB | 26.0 MiB | 4,359 | 392,040,567 | 11.44 ms |
| 2 ? 1,000,000 concurrent | 3.184?3.187 s per archive | 315.1 MiB combined | 26.6 MiB combined | 2,710 each | 284,062,841 each | 48.66 ms |

The normal one-million process high-water mark was 229,736 KiB RSS. Logical metadata was 268,000,000 bytes, path slabs used 96,468,992 bytes, and temporary metadata/index storage was zero. Tests exercised 10,000, 10,001, 65,535 and 65,536 actual entries. Separate virtual malformed tests reject 1,000,001 declarations, contradictory ZIP64 and short or missing central records. A forged but plausible million-entry footer reached the first malformed directory record and was rejected in under 350,000 physical bytes. The 200 GB virtual ZIP64 offset regression also remains in the suite.

Run the same benchmark with `node --expose-gc --require ts-node/register scripts/benchmark-project-zip.cjs`. Optional arguments are entry counts, `--reverse`, or `--parallel 1000000 1000000` for two inspections in one process. The benchmark creates and removes only its private temporary workspace.

## Compatibility and independent review

No durable storage schema, quota charge, ACL, file association, lifecycle, credential, or network setting changes. Both ACL versions and existing Session 7J journals, invSys fields and Recycle Bin tombstones remain readable. Previously committed files are served through the existing storage and access paths. A compatible app-only rollback to 7J-R1 preserves previously committed files. An unfinished archive requiring the new limits may fail finalization under 7J-R1. Preserve its staged bytes and journal for compatible roll-forward. The older pre-7J and ACL-v2 downgrade boundaries still apply.

Real-file measurements are local Linux container results, with newly generated files likely in filesystem cache. They exclude the upload, disk sync and full-file SHA passes. The DS920+ uses the J4125 and has 4 GB standard memory. Acceptance must measure cold-cache HDD behavior with representative payload sizes and directory order, simultaneous validations and navigation, whole-upload hashing, timeouts, quota and staging recovery. Highly shuffled archives and long names or metadata can exhaust explicit limits. Verify with disposable archives before engineering use, preserve zero published ports and retain a coherent CouchDB/managed-storage checkpoint. No NAS access, production change or deployment occurred. [Synology DS920+ data sheet](https://global.download.synology.com/download/Document/Hardware/DataSheet/DiskStation/20-year/DS920%2B/enu/Synology_DS920_Plus_Data_Sheet_enu.pdf) ? [PKWARE APPNOTE](https://support.pkware.com/pkzip/appnote)

## Exact paths

- `docs/development-session-7k.md`
- `docs/managed-uploads.md`
- `scripts/benchmark-project-zip.cjs`
- `src/files/archive-index.ts`
- `src/files/archive-scale.test.ts`
- `src/files/archive-validation.ts`
- `src/files/managed-storage.service.ts`
- `src/files/managed-upload.http.test.ts`
- `src/files/project-formats.ts`
- `src/files/upload-types.ts`
- `test/fixtures/generated-zip.ts`
- `test/integration/managed-uploads.test.ts`
- `views/uploads.hbs`

## Verified source and CI

Final implementation SHA `0b7928e31608293235183d0d9be8d616a77815ab`. This evidence-only update follows that source commit.

The local clean install, 627-test regression, typecheck, production build, dependency consistency, 11 Compose isolation checks and whitespace checks passed. The full npm audit, production-only npm audit, and npm audit inside the production Docker image each found zero known vulnerabilities. No dependency changes were needed. The locally inspected production build was Node.js v22.24.0 on `linux/amd64` with matching source label and image ID `sha256:fbf77824efb1d04c844658b6908a3ff264b1ce59b1d4a1f599b8e1dbacda3d83`.

| Exact implementation CI suite | Passed |
| --- | ---: |
| Linux unit, HTTP and tooling | 627 |
| Real CouchDB and Redis | 101 |
| Production Docker and Compose persistence | 67 |
| Windows tooling | 82 |
| Windows upload, filesystem, sharing and formats | 307 |
| Docker 24.0.2 Unix transport | 13 |
| Compose 2.20.1 configuration | 11 |
| **Total** | **1,208** |

The exact implementation run had zero failures, cancellations and skips. The real-service job passed the standard and resumable ZIP64 upload case, malformed finalization denial, and verified cleanup. Existing ACL, session, storage and Docker isolation tests remained enabled. [Exact implementation CI](https://github.com/justinwj/portal-bsc/actions/runs/48932777360) ? [Real-service log](https://github.com/justinwj/portal-bsc/actions/runs/48932777360/job/150498846935) ? [Docker persistence log](https://github.com/justinwj/portal-bsc/actions/runs/48932777360/job/150498846960)

A further real one-million-entry run with 192-byte paths produced a 460,000,098-byte archive and a 238,000,000-byte central directory. It passed in 2.011 seconds with 315.0 MiB sampled peak RSS, 184 MiB of path slabs, and 4,999 reads covering 506,102,675 physical bytes. Cleanup was verified. This checks path lengths near the configured slab budget on the same constrained Node 22 container setup.
