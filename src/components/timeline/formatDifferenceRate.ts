export function formatDifferenceRate(rate: number, decimals: number) {
  const percent = rate * 100
  if (percent > 0 && percent < 0.001) return '<0.001%'
  return `${percent.toFixed(percent > 0 && percent < 0.1 ? 3 : decimals)}%`
}
