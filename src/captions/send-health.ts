/**
 * Whether captions are reaching YouTube. Every caption POST already goes through CaptionPipeline.sendCaption:
 * this only records the answer of that POST (memory only, no call, nothing slower). Reported to pigateway so that
 * it can alert when captions keep failing; one failed try is not enough for that.
 */
export interface CaptionSendHealthSnapshot {
  /** Accepted captions since start. */
  accepted: number;
  /** Failed POSTs in a row. Reset by the next accepted caption. */
  consecutiveFailures: number;
  /** Epoch ms of the last accepted caption, or null. */
  lastOkAt: number | null;
  /** Epoch ms of the last failed POST, or null. */
  lastFailAt: number | null;
  lastStatusCode: number | null;
  /** Short reason of the last failure (no addresses or keys; the sender already redacts). */
  lastError: string | null;
}

const ERROR_MAX = 160;

export class CaptionSendHealth {
  #snap: CaptionSendHealthSnapshot = {
    accepted: 0,
    consecutiveFailures: 0,
    lastOkAt: null,
    lastFailAt: null,
    lastStatusCode: null,
    lastError: null,
  };

  record(ok: boolean, at: number, statusCode: number | null, error: string | null): void {
    if (ok) {
      this.#snap = {
        ...this.#snap,
        accepted: this.#snap.accepted + 1,
        consecutiveFailures: 0,
        lastOkAt: at,
        lastStatusCode: statusCode,
        lastError: null,
      };
      return;
    }
    this.#snap = {
      ...this.#snap,
      consecutiveFailures: this.#snap.consecutiveFailures + 1,
      lastFailAt: at,
      lastStatusCode: statusCode,
      lastError: error ? error.slice(0, ERROR_MAX) : null,
    };
  }

  snapshot(): CaptionSendHealthSnapshot {
    return { ...this.#snap };
  }
}
