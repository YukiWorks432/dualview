import { ChevronLeft, ChevronRight, ScanSearch, Undo2 } from 'lucide-react'
import { useLayoutEffect, useState, type MouseEvent, type RefObject } from 'react'

import type { NormalizedDifferenceRegion } from '../../lib/difference/regions'

interface Selection {
  regions: readonly NormalizedDifferenceRegion[]
  index: number
  actualSize: boolean
}

// 一時的な表示だけを置き換える。手動の倍率・移動量は共有ストアに残す。
export function useRegionZoom(
  container: RefObject<HTMLDivElement | null>,
  { regions, aspectRatio }: { regions: readonly NormalizedDifferenceRegion[]; aspectRatio: number },
  sourceWidth: number | undefined,
) {
  const [selection, select] = useState<Selection | null>(null)
  const [width, setWidth] = useState(0)
  const active = selection?.regions === regions ? selection : null
  if (selection && !active) select(null)
  const region = active && regions[active.index]

  useLayoutEffect(() => {
    if (!selection) return
    const map = container.current?.querySelector<SVGSVGElement>('svg[data-region-map]')
    if (!map || !active) return
    // SVG の余白を除いた拡大前の映像幅。左右に並べた場合は片側の幅を使う。
    const measure = () => setWidth(Math.min(map.clientWidth, map.clientHeight * aspectRatio))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(map)
    return () => observer.disconnect()
  }, [container, selection, active, aspectRatio])

  function onDoubleClick(event: MouseEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest('button')) return
    if (active) {
      select(null)
      return
    }
    for (const map of event.currentTarget.querySelectorAll<SVGSVGElement>('svg[data-region-map]')) {
      const matrix = map.getScreenCTM()
      if (!matrix) continue
      const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse())
      const x = point.x / aspectRatio
      const index = regions.findIndex(
        (r) => x >= r.x && x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height,
      )
      if (index !== -1) {
        select({ regions, index, actualSize: false })
        return
      }
    }
  }

  let transform
  if (region && width) {
    const zoom =
      active.actualSize && sourceWidth
        ? sourceWidth / width
        : Math.max(1, Math.min(10, 0.8 / Math.max(region.width, region.height)))
    const x = (0.5 - region.x - region.width / 2) * width * zoom
    const y = (0.5 - region.y - region.height / 2) * (width / aspectRatio) * zoom
    transform = { transform: `translate(${x}px, ${y}px) scale(${zoom})`, transformOrigin: 'center' }
  }

  const controls = regions.length > 0 && (
    <div
      role="group"
      aria-label="Difference zoom"
      className="absolute bottom-3 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1 rounded-lg border border-white/15 bg-black/85 p-1 text-xs whitespace-nowrap text-white shadow-md [&_button]:inline-flex [&_button]:h-7 [&_button]:items-center [&_button]:gap-1 [&_button]:rounded [&_button]:px-1.5 [&_button:hover]:bg-white/15"
      onMouseDown={(event) => event.stopPropagation()}
    >
      {!active ? (
        <button type="button" onClick={() => select({ regions, index: 0, actualSize: false })}>
          <ScanSearch className="size-4" /> Zoom to change
        </button>
      ) : (
        <>
          {regions.length > 1 && (
            <>
              <button
                type="button"
                aria-label="Previous change"
                onClick={() =>
                  select({ ...active, index: (active.index + regions.length - 1) % regions.length })
                }
              >
                <ChevronLeft className="size-4" />
              </button>
              <span className="tabular-nums">
                {active.index + 1}/{regions.length}
              </span>
              <button
                type="button"
                aria-label="Next change"
                onClick={() => select({ ...active, index: (active.index + 1) % regions.length })}
              >
                <ChevronRight className="size-4" />
              </button>
            </>
          )}
          {sourceWidth && (
            <button
              type="button"
              title="One source pixel per CSS pixel (A)"
              aria-pressed={active.actualSize}
              className="aria-pressed:bg-accent/50"
              onClick={() => select({ ...active, actualSize: !active.actualSize })}
            >
              1:1
            </button>
          )}
          <button type="button" onClick={() => select(null)}>
            <Undo2 className="size-3.5" /> Restore
          </button>
        </>
      )}
    </div>
  )
  return { transform, controls, onDoubleClick, restore: () => select(null) }
}
