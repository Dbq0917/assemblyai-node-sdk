import { EnergyVad } from "../../src/services/streaming/energy-vad";

const FRAME = 320;

function silence(): Float32Array {
  return new Float32Array(FRAME);
}

function tone(amp: number): Float32Array {
  const f = new Float32Array(FRAME);
  for (let i = 0; i < FRAME; i++) f[i] = amp * Math.sin((2 * Math.PI * i) / 16);
  return f;
}

describe("EnergyVad", () => {
  it("reports silent frames as inactive after the noise floor adapts", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    // Warm up noise floor with silence.
    for (let i = 0; i < 5; i++) vad.process(silence());
    expect(vad.process(silence()).active).toBe(false);
  });

  it("triggers on a tone significantly above the noise floor", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    for (let i = 0; i < 5; i++) vad.process(silence());
    expect(vad.process(tone(0.5)).active).toBe(true);
  });

  it("holds active state through hangover frames", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 3 });
    for (let i = 0; i < 5; i++) vad.process(silence());
    expect(vad.process(tone(0.5)).active).toBe(true);
    expect(vad.process(silence()).active).toBe(true);
    expect(vad.process(silence()).active).toBe(true);
    expect(vad.process(silence()).active).toBe(true);
    expect(vad.process(silence()).active).toBe(false);
  });

  it("reset() restores initial state", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 5 });
    vad.process(tone(0.9));
    expect(vad.process(silence()).active).toBe(true); // in hangover
    vad.reset();
    expect(vad.process(silence()).active).toBe(false);
  });

  it("returns RMS energy alongside the activity decision", () => {
    const vad = new EnergyVad();
    const result = vad.process(tone(0.5));
    expect(result.energy).toBeGreaterThan(0);
    expect(result.energy).toBeLessThan(1);
  });

  it("treats frames containing NaN as silence and never poisons the noise floor", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    for (let i = 0; i < 5; i++) vad.process(silence());

    const nanFrame = new Float32Array(FRAME).fill(NaN);
    const result = vad.process(nanFrame);
    expect(result.active).toBe(false);
    expect(result.energy).toBe(0);

    // The floor stayed finite: a real loud tone is still detected afterwards.
    expect(vad.process(tone(0.5)).active).toBe(true);
  });

  it("treats Infinity samples as silence instead of locking the detector", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    const infFrame = new Float32Array(FRAME).fill(Infinity);
    expect(vad.process(infFrame).active).toBe(false);
    expect(vad.process(tone(0.5)).active).toBe(true);
  });

  it("falls back to the initial floor when state is externally corrupted", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    // Simulate a poisoned detector (e.g. pre-fix NaN propagation).
    (vad as unknown as { noiseFloor: number }).noiseFloor = NaN;
    expect(vad.process(tone(0.5)).active).toBe(true);
  });

  it("rejects a non-positive initial noise floor", () => {
    const vad = new EnergyVad({ initialNoiseFloor: NaN });
    expect(vad.process(tone(0.5)).active).toBe(true);
  });

  it("preserves the adapted noise floor across snapshot/restore", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4, hangoverFrames: 0 });
    // Adapt the floor with repeated silence.
    for (let i = 0; i < 20; i++) vad.process(silence());
    const archive = vad.snapshot();

    const restored = new EnergyVad({ initialNoiseFloor: 1e-4 });
    expect(restored.restore(archive)).toBe(true);
    expect((restored as unknown as { noiseFloor: number }).noiseFloor).toBe(
      (vad as unknown as { noiseFloor: number }).noiseFloor,
    );
  });

  it("rejects a corrupt snapshot and keeps its current floor", () => {
    const vad = new EnergyVad({ initialNoiseFloor: 1e-4 });
    const before = (vad as unknown as { noiseFloor: number }).noiseFloor;
    expect(vad.restore({ noiseFloor: NaN, hangoverRemaining: 0 })).toBe(false);
    expect(vad.restore({ noiseFloor: -1, hangoverRemaining: 0 })).toBe(false);
    expect(vad.restore(null)).toBe(false);
    expect((vad as unknown as { noiseFloor: number }).noiseFloor).toBe(before);
  });
});
