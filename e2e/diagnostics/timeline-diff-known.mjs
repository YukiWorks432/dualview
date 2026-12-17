// TIMELINE-DIFF.md の合成素材にだけ適用する。任意の素材では欠落も正しい結果になり得る。
export function validateKnownComparison(frames) {
  const count = 9000
  if (frames.length !== count) return [`Expected ${count} intervals, got ${frames.length}`]
  const errors = []
  for (const [i, frame] of frames.entries()) {
    const expectedRate = i % 150 === 60 ? 0.125 : 0
    const times = [
      [frame.startTime, i / 30],
      [frame.endTime, (i + 1) / 30],
      [frame.sampleTime, (i + 0.5) / 30],
    ]
    if (
      times.some(
        ([actual, expected]) => !Number.isFinite(actual) || Math.abs(actual - expected) > 1e-7,
      ) ||
      frame.status !== 'compared' ||
      frame.clipAId !== 'a' ||
      frame.clipBId !== 'b' ||
      frame.differenceRate !== expectedRate
    ) {
      errors.push(`Unexpected interval ${i} (expected rate ${expectedRate})`)
      if (errors.length === 10) break
    }
  }
  return errors
}
