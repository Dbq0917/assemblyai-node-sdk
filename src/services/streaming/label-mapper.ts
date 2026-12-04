import { StreamingWord, TurnEvent } from "../../types/streaming";
import { Channel, VadFrame } from "../../types/streaming/dual-channel";

export type LabelMapperParams = {
  /** Per-word energy ratio above which a channel is declared dominant. */
  dominanceRatio: number;
};

/** Serializable archive of a `VadTimeline` for disconnect recovery. */
export type VadTimelineSnapshot = {
  windowMs: number;
  /** Frames in stream-relative ms order. */
  frames: VadFrame[];
  /**
   * High-water mark of confirmed stream positions. Frames older than this are
   * stale and rejected on insert.
   */
  confirmedTs: number;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidFrame(frame: VadFrame): boolean {
  return (
    typeof frame === "object" &&
    frame !== null &&
    isFiniteNumber(frame.ts) &&
    typeof frame.channel === "string" &&
    frame.channel.length > 0 &&
    typeof frame.active === "boolean" &&
    isFiniteNumber(frame.rms)
  );
}

/**
 * Largest index whose frame has `ts <= targetTs` (binary search over the
 * ordered frame store, including the compacted `head` offset). Returns
 * `head - 1` when every kept frame is newer than `targetTs`.
 */
function upperBoundTs(
  frames: VadFrame[],
  head: number,
  targetTs: number,
): number {
  let lo = head;
  let hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].ts <= targetTs) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Ring buffer of VAD frames kept in stream-relative ms order.
 *
 * Frames from two independent channels can arrive out of order, so inserts
 * are placed in timestamp order rather than appended: an out-of-order frame
 * must not land ahead of newer frames, or `framesInWindow`'s ordered scan
 * would stop early and return an empty window for the real frames.
 *
 * `confirmPosition` advances a high-water mark once a turn has been
 * attributed up to that position. Any frame older than the mark is a stale
 * re-delivery and is rejected on insert. Confirmed frames are also pruned
 * from the store so old channel attribution cannot linger behind.
 *
 * Runtime-agnostic — no DOM or Web Audio dependencies.
 */
export class VadTimeline {
  private frames: VadFrame[] = [];
  private head = 0;
  private confirmedTs = 0;

  constructor(private readonly windowMs: number) {}

  /**
   * Insert a frame in timestamp order.
   *
   * @returns `true` when the frame was stored; `false` when it was rejected
   * (malformed or older than the confirmed position).
   */
  pushFrame(frame: VadFrame): boolean {
    if (!isValidFrame(frame)) return false;
    if (frame.ts < this.confirmedTs) return false;

    // Insert just before the first frame with a strictly larger timestamp so
    // equal-timestamp frames keep their arrival order (and channel order for
    // the two channels sharing a timestamp).
    const insertAt = Math.max(
      this.head,
      upperBoundTs(this.frames, this.head, frame.ts) + 1,
    );
    this.frames.splice(insertAt, 0, frame);

    this.evict(frame.ts - this.windowMs);
    return true;
  }

  /**
   * Advance the confirmed high-water mark. Frames at or before the mark are
   * attributed already; older frames arriving afterwards are discarded.
   */
  confirmPosition(ts: number): void {
    if (!isFiniteNumber(ts) || ts <= this.confirmedTs) return;
    this.confirmedTs = ts;
    this.evict(this.confirmedTs);
  }

  /** Current confirmed position in stream-relative ms. */
  getConfirmedTs(): number {
    return this.confirmedTs;
  }

  /** Drop retained frames with `ts < cutoff` from the front of the store. */
  private evict(cutoff: number): void {
    while (
      this.head < this.frames.length &&
      this.frames[this.head].ts < cutoff
    ) {
      this.head++;
    }
    if (this.head > 1024 && this.head * 2 > this.frames.length) {
      this.frames = this.frames.slice(this.head);
      this.head = 0;
    }
  }

  framesInWindow(startMs: number, endMs: number): VadFrame[] {
    const out: VadFrame[] = [];
    for (let i = this.head; i < this.frames.length; i++) {
      const f = this.frames[i];
      if (f.ts < startMs) continue;
      if (f.ts > endMs) break;
      out.push(f);
    }
    return out;
  }

  /** Archive the ordered frames and the confirmed position for recovery. */
  snapshot(): VadTimelineSnapshot {
    return {
      windowMs: this.windowMs,
      frames: this.frames.slice(this.head),
      confirmedTs: this.confirmedTs,
    };
  }

  /**
   * Restore from an archive produced by `snapshot()`.
   *
   * @returns `true` on success. A malformed archive (wrong window, bad frame
   * shape, non-finite values) is rejected wholesale and leaves the current
   * timeline untouched, so a corrupt archive can never wedge the detector.
   */
  restore(snapshot: VadTimelineSnapshot): boolean {
    if (
      typeof snapshot !== "object" ||
      snapshot === null ||
      !isFiniteNumber(snapshot.windowMs) ||
      snapshot.windowMs !== this.windowMs ||
      !isFiniteNumber(snapshot.confirmedTs) ||
      snapshot.confirmedTs < 0 ||
      !Array.isArray(snapshot.frames)
    ) {
      return false;
    }

    const frames: VadFrame[] = [];
    let lastTs = 0;
    for (const frame of snapshot.frames) {
      if (!isValidFrame(frame) || frame.ts < snapshot.confirmedTs) return false;
      if (frames.length > 0 && frame.ts < lastTs) return false;
      frames.push(frame);
      lastTs = frame.ts;
    }

    this.frames = frames;
    this.head = 0;
    this.confirmedTs = snapshot.confirmedTs;
    this.evict(lastTs - this.windowMs);
    return true;
  }

  clear(): void {
    this.frames = [];
    this.head = 0;
    this.confirmedTs = 0;
  }
}

/**
 * Sum per-channel active RMS over a window. Returns a Map from channel name
 * to total score. Channels with zero score are omitted.
 */
function scoreChannels(frames: VadFrame[]): Map<string, number> {
  const scores = new Map<string, number>();
  for (const f of frames) {
    if (!f.active) continue;
    scores.set(f.channel, (scores.get(f.channel) ?? 0) + f.rms);
  }
  return scores;
}

/**
 * Decide which channel was dominant during a word's `[start, end]` window.
 *
 * - If no channel has any active VAD energy → `"unknown"`.
 * - If the top channel beats the runner-up by at least `dominanceRatio` → top channel.
 * - Else: top channel wins on absolute score; exact ties → `"unknown"`.
 */
export function attributeWord(
  word: StreamingWord,
  timeline: VadTimeline,
  params: LabelMapperParams,
): Channel {
  const scores = scoreChannels(timeline.framesInWindow(word.start, word.end));
  if (scores.size === 0) return "unknown";
  const sorted = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length === 1) return sorted[0][0];
  const [topName, topScore] = sorted[0];
  const [runnerName, runnerScore] = sorted[1];
  if (topScore >= params.dominanceRatio * runnerScore) return topName;
  if (topScore > runnerScore) return topName;
  if (runnerScore > topScore) return runnerName;
  return "unknown";
}

/**
 * Duration-weighted majority of word channels. `"unknown"` if there are no
 * words, every word resolved to `"unknown"`, or two channels tie exactly.
 */
export function rollUpTurnChannel(words: StreamingWord[]): Channel {
  const totals = new Map<string, number>();
  for (const w of words) {
    if (!w.channel || w.channel === "unknown") continue;
    const dur = Math.max(0, w.end - w.start);
    totals.set(w.channel, (totals.get(w.channel) ?? 0) + dur);
  }
  if (totals.size === 0) return "unknown";
  const sorted = [...totals.entries()].sort((a, b) => b[1] - a[1]);
  if (sorted.length === 1) return sorted[0][0];
  const [topName, topMs] = sorted[0];
  const [, runnerMs] = sorted[1];
  if (topMs === runnerMs) return "unknown";
  return topName;
}

/**
 * Mutate `turn` in place: write `turn.words[i].channel` for every word and set
 * `turn.channel` to the duration-weighted rollup.
 *
 * Returns `void` because the transcriber owns the `TurnEvent` ref and forwards
 * the same object to the customer listener — no need to allocate a copy.
 */
export function attributeTurn(
  turn: TurnEvent,
  timeline: VadTimeline,
  params: LabelMapperParams,
): void {
  for (const w of turn.words) {
    w.channel = attributeWord(w, timeline, params);
  }
  turn.channel = rollUpTurnChannel(turn.words);
}
