import {
  VadDetector,
  VadDetectorResult,
} from "../../types/streaming/dual-channel";

/** Serializable state of an `EnergyVad` for disconnect recovery. */
export type EnergyVadSnapshot = {
  noiseFloor: number;
  hangoverRemaining: number;
};

export type EnergyVadParams = {
  /** Threshold = noiseFloor * thresholdRatio. Default 3.0 (~ +9.5 dB above noise). */
  thresholdRatio?: number;
  /** EMA smoothing for the noise-floor estimate when frame is non-speech. Default 0.05. */
  noiseFloorAlpha?: number;
  /** Hangover in frames: stay "active" this many frames after the last speech frame. Default 10 (\~200 ms at 20 ms frames). */
  hangoverFrames?: number;
  /** Initial noise floor estimate. Default 1e-4. Adaptive after the first non-speech frame. */
  initialNoiseFloor?: number;
};

/**
 * Energy-based VAD with adaptive noise-floor tracking and hangover. Pure JS,
 * no dependencies. Suitable for the "which physical channel is speaking" task
 * because the channels are already physically separated at capture — the harder
 * problem (speech vs. non-speech in the wild) is one a customer can swap in a
 * DNN VAD for via the `createVad` parameter.
 *
 * Tuning notes:
 * - thresholdRatio below 2 will treat anything above noise as speech (too sensitive).
 * - thresholdRatio above 6 will miss quiet utterance onsets/offsets.
 * - noiseFloorAlpha above 0.1 makes the floor track quickly (good for non-stationary
 *   background) but risks slowly adapting *up* to a sustained low voice.
 */
export class EnergyVad implements VadDetector {
  private readonly thresholdRatio: number;
  private readonly noiseFloorAlpha: number;
  private readonly hangoverFrames: number;
  private readonly initialNoiseFloor: number;
  private noiseFloor: number;
  private hangoverRemaining = 0;

  constructor(params: EnergyVadParams = {}) {
    this.thresholdRatio = params.thresholdRatio ?? 3.0;
    this.noiseFloorAlpha = params.noiseFloorAlpha ?? 0.05;
    this.hangoverFrames = params.hangoverFrames ?? 10;
    const initial = params.initialNoiseFloor ?? 1e-4;
    // A non-finite or non-positive initial floor would make every threshold
    // comparison non-finite (NaN → active is always false) and never recover.
    this.initialNoiseFloor =
      Number.isFinite(initial) && initial > 0 ? initial : 1e-4;
    this.noiseFloor = this.initialNoiseFloor;
  }

  process(frame: Float32Array): VadDetectorResult {
    // A device change can feed a frame containing NaN/Infinity. One such
    // sample used to poison the running RMS and, via the EMA, the noise floor
    // permanently — after that every threshold comparison was non-finite and
    // speech could never be detected again. Treat a frame with any non-finite
    // sample as a non-speech zero-energy frame instead.
    let sawNonFinite = false;
    let sumSq = 0;
    for (let i = 0; i < frame.length; i++) {
      const sample = frame[i];
      if (!Number.isFinite(sample)) {
        sawNonFinite = true;
        continue;
      }
      sumSq += sample * sample;
    }
    const rms =
      sawNonFinite || frame.length === 0 ? 0 : Math.sqrt(sumSq / frame.length);

    // Self-heal: if state was corrupted externally (e.g. a restored archive
    // with bad values), fall back to the initial floor instead of staying
    // wedged for the rest of the session.
    if (!Number.isFinite(this.noiseFloor) || this.noiseFloor <= 0) {
      this.noiseFloor = this.initialNoiseFloor;
    }
    if (
      !Number.isFinite(this.hangoverRemaining) ||
      this.hangoverRemaining < 0
    ) {
      this.hangoverRemaining = 0;
    }

    const threshold = this.noiseFloor * this.thresholdRatio;
    let active = rms > threshold;

    if (sawNonFinite) {
      // Never declare speech on untrusted samples; keep the adaptive floor
      // frozen for this frame so it cannot drift toward a bogus reading.
      active = false;
      if (this.hangoverRemaining > 0) this.hangoverRemaining--;
    } else if (active) {
      this.hangoverRemaining = this.hangoverFrames;
    } else if (this.hangoverRemaining > 0) {
      this.hangoverRemaining--;
      active = true;
      // While in hangover, do not update noise floor — RMS may still reflect tail energy.
    } else {
      const next =
        this.noiseFloor * (1 - this.noiseFloorAlpha) +
        rms * this.noiseFloorAlpha;
      // Keep the floor finite and positive even if a bad RMS slips through.
      if (Number.isFinite(next) && next > 0) this.noiseFloor = next;
    }

    return { active, energy: rms };
  }

  reset(): void {
    this.noiseFloor = this.initialNoiseFloor;
    this.hangoverRemaining = 0;
  }

  /** Archive the adapted noise floor and hangover for disconnect recovery. */
  snapshot(): EnergyVadSnapshot {
    return {
      noiseFloor: this.noiseFloor,
      hangoverRemaining: this.hangoverRemaining,
    };
  }

  /**
   * Restore adapted state from an archive.
   *
   * @returns `true` when the archive was valid finite state. A corrupt
   * archive is rejected (state left untouched) so the detector keeps running
   * on its current floor rather than being locked up by NaN.
   */
  restore(snapshot: unknown): boolean {
    if (
      typeof snapshot !== "object" ||
      snapshot === null ||
      !Number.isFinite((snapshot as EnergyVadSnapshot).noiseFloor) ||
      (snapshot as EnergyVadSnapshot).noiseFloor <= 0 ||
      !Number.isFinite((snapshot as EnergyVadSnapshot).hangoverRemaining) ||
      (snapshot as EnergyVadSnapshot).hangoverRemaining < 0
    ) {
      return false;
    }
    const archived = snapshot as EnergyVadSnapshot;
    this.noiseFloor = archived.noiseFloor;
    this.hangoverRemaining = Math.floor(archived.hangoverRemaining);
    return true;
  }
}
