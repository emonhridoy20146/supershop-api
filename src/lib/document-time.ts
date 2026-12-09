/**
 * docs/08 §5–6 (D-252): a document pushed by a desktop counter happened earlier, offline. While
 * the sync service replays it through the ordinary services, those services date it by the
 * document — its business day, a shift's opening and closing time, a return's time — and relax
 * the rules a past event can no longer obey, so they flag instead of refusing.
 *
 * Kept in an AsyncLocalStorage scope so the ordinary services keep their signatures; outside a
 * replay `documentNow()` is simply the current time.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export interface SyncReplay {
  /** When the document happened (the counter's clock corrected by its offset). */
  readonly at: Date;
  readonly terminalId: string;
  /** The invoice number the counter printed (sales only, docs/08 §3). */
  readonly invoiceNo?: string;
  /** The counter's shift the document belongs to (a sale, return or void names it). */
  readonly shiftId?: string;
  /** D-254: the sale's gift card and wallet payments, each paid by a hold the counter took. */
  readonly holds?: readonly { readonly paymentIndex: number; readonly holdId: string }[];
  /** Notes the services leave for the sync service to turn into review flags. */
  readonly notes: Record<string, unknown>;
}

const storage = new AsyncLocalStorage<SyncReplay>();

/** Runs `work` as the replay of a pushed document. */
export function replayDocument<T>(replay: SyncReplay, work: () => Promise<T>): Promise<T> {
  return storage.run(replay, work);
}

/** The pushed document being replayed, or null for an ordinary request. */
export function currentReplay(): SyncReplay | null {
  return storage.getStore() ?? null;
}

/** The time the current document happened: the replayed document's, else now. */
export function documentNow(): Date {
  const replay = storage.getStore();
  return replay ? new Date(replay.at.getTime()) : new Date();
}

/** Leaves a note on the replayed document (no-op outside a replay). */
export function noteOnReplay(key: string, value: unknown): void {
  const replay = storage.getStore();
  if (replay) replay.notes[key] = value;
}
