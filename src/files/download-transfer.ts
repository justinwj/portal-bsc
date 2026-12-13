import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';

export type DownloadFailure = 'transport_disconnected' | 'source_failure' | 'source_verification_failed'
  | 'integrity_mismatch' | 'unclassified_failure';

export async function transferDownload(
  source: Readable, response: ServerResponse, size: number, sha256?: string,
): Promise<DownloadFailure | undefined> {
  const hash = sha256 === undefined ? undefined : createHash('sha256');
  const alreadyDisconnected = response.destroyed || response.closed;
  let transferred = 0;
  let finalChunk: Buffer | undefined;
  let failure: 'integrity_mismatch' | 'source_failure' | undefined;
  let stoppedSource = false;
  let responseClosedEarly = false;

  const verifier = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      transferred += chunk.length;
      if (transferred > size) {
        failure = 'integrity_mismatch';
        callback(new Error('File length exceeds its metadata'));
        return;
      }
      hash?.update(chunk);
      // Withhold the final bytes until the entire stream passes verification.
      if (transferred === size) {
        finalChunk = chunk;
        callback();
      } else {
        callback(null, chunk);
      }
    },
    flush(callback) {
      if (transferred !== size || (hash && hash.digest('hex') !== sha256)) {
        failure = 'integrity_mismatch';
        callback(new Error('Incomplete or corrupt file transfer'));
        return;
      }
      callback(null, finalChunk);
    },
  });

  // Observe the descriptor independently. A single pipeline would destroy it
  // with the response's error, which can mask a pending read or close error.
  const sourceSettled = finished(source, { writable: false, cleanup: true }).catch((error: NodeJS.ErrnoException) => {
    if (stoppedSource && !source.errored && error.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
    failure = 'source_failure';
    if (!alreadyDisconnected) verifier.destroy(error);
  });
  const stopSource = () => {
    if (source.destroyed) return;
    stoppedSource = true;
    source.destroy();
  };
  if (alreadyDisconnected) {
    stopSource();
    await sourceSettled;
    return failure ?? 'transport_disconnected';
  }
  const onResponseClose = () => {
    if (response.writableFinished) return;
    responseClosedEarly = true;
    stopSource();
  };

  response.once('close', onResponseClose);
  try {
    source.pipe(verifier);
    await pipeline(verifier, response);
    await sourceSettled;
    return failure;
  } catch (error) {
    stopSource();
    await sourceSettled;
    if (failure) return failure;
    const code = (error as NodeJS.ErrnoException)?.code;
    if (responseClosedEarly && ['ERR_STREAM_PREMATURE_CLOSE', 'ECONNRESET', 'EPIPE'].includes(code ?? '')) {
      return 'transport_disconnected';
    }
    return 'unclassified_failure';
  } finally {
    response.off('close', onResponseClose);
    source.unpipe(verifier);
  }
}
