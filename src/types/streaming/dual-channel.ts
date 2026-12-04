/**
 * Physical input channel that a word/turn was attributed to.
 * - A channel name declared in `StreamingTranscriberParams.channels` (e.g. `"mic"`, `"system"`).
 * - `"unknown"`: no channel was clearly dominant during the word's time window (silent
 *   or all channels evenly active under our threshold).
 *
 * This is independent of AssemblyAI's diarization `speaker_label` / `words[i].speaker`,
 * which identifies voices by acoustic characteristics. A given speaker_label can map
 * to any physical channel; the two dimensions can disagree.
 */
export type Channel = string | "unknown";

/**
 * Per-channel, per-frame VAD observation emitted by `StreamingTranscriber` when running
 * in dual-channel mode. `ts` is stream-relative milliseconds, derived from the
 * per-channel sample counter — the same reference frame as `StreamingWord.start` /
 * `.end`, so per-word lookups need no conversion.
 */
export type VadFrame = {
  ts: number;
  channel: string;
  active: boolean;
  rms: number;
};

export type VadDetectorResult = {
  active: boolean;
  energy: number;
};

/**
 * Pluggable per-channel voice-activity detector. The default `EnergyVad` is energy-based
 * with an adaptive noise-floor threshold; callers can drop in a DNN-backed detector
 * (e.g. Silero via `@ricky0123/vad-web`) for noisier environments.
 *
 * A separate `VadDetector` instance is held per channel; do not assume cross-channel
 * state. Frames are fixed-size at the transcriber's target sample rate.
 */
export interface VadDetector {
  process(frame: Float32Array): VadDetectorResult;
  reset(): void;
  /**
   * Optional. Serialize the detector's adapted state (e.g. noise floor) so a
   * disconnect recovery can continue with the same per-channel state instead
   * of resetting it. Detectors without these methods simply cannot be
   * snapshotted; recovery then keeps the live detector untouched.
   */
  snapshot?: () => unknown;
  /**
   * Optional. Restore state produced by `snapshot`. Must return `false`
   * (leaving current state untouched) when the archive is malformed rather
   * than throwing, so a corrupt archive cannot wedge the detector.
   */
  restore?: (snapshot: unknown) => boolean;
}

/**
 * Thrown when `DualChannelCapture` is constructed in a non-browser environment
 * (no `globalThis.AudioContext`). The helper is intentionally surfaced from the
 * main entrypoint so the import path is uniform across runtimes; the runtime
 * guard moves to construction time.
 */
export class BrowserOnlyError extends Error {
  constructor(
    message = "DualChannelCapture requires a browser environment (AudioContext is undefined).",
  ) {
    super(message);
    this.name = "BrowserOnlyError";
  }
}

/**
 * Archive of one channel's live processing state, captured on disconnect and
 * replayed on recovery. The detector payload is opaque to callers — each
 * `VadDetector` defines its own snapshot shape (see
 * {@link EnergyVad.snapshot}). A missing/`null` detector payload means the
 * detector was not snapshot-capable and recovery leaves its live state alone.
 */
export type DualChannelChannelSnapshot = {
  name: string;
  /** Interleaved Int16 PCM queued for the next mix flush. */
  pendingSamples: number[];
  /** Total target-rate samples ingested since the session started. */
  samplesReceived: number;
  /** Partial 20 ms VAD frame accumulated across `sendAudio` calls. */
  vadFloatBuffer: number[];
  /** Fill index into `vadFloatBuffer`. */
  vadBufferIdx: number;
  /** Detector-specific state (e.g. adapted noise floor), when supported. */
  vadState: unknown;
};

/**
 * Serializable archive of a dual-channel `StreamingTranscriber`'s full local
 * state for disconnect recovery. Designed to survive `JSON.stringify` /
 * `JSON.parse` round trips, so callers can persist it anywhere.
 */
export type DualChannelSnapshot = {
  version: 1;
  /** Ordered VAD frames and the confirmed high-water mark. */
  timeline: {
    windowMs: number;
    frames: VadFrame[];
    confirmedTs: number;
  };
  /** `turn_order` values already attributed and emitted to the caller. */
  confirmedTurnOrders: number[];
  /** Per-channel VAD and mix-buffer state. */
  channels: DualChannelChannelSnapshot[];
  /**
   * Per-`speaker_label` cumulative active-VAD RMS per channel, present only
   * for the `speaker-history` unknown-channel resolution method.
   */
  speakerHistory?: Record<string, Record<string, number>>;
};
