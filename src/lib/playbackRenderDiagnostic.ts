declare global {
  interface Window {
    __dualviewRenderCounts?: Record<string, number>
  }
}

export function countPlaybackRender(component: string) {
  const counts = (window.__dualviewRenderCounts ??= {})
  counts[component] = (counts[component] ?? 0) + 1
}
