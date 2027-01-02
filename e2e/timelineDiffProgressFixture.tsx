import '@vitejs/plugin-react/preamble'
import { createRoot } from 'react-dom/client'

import { TimelineDiffControls } from '../src/components/timeline/TimelineDiffControls'
import { TimelineDiffLane } from '../src/components/timeline/TimelineDiffLane'

import '../src/index.css'

export { useTimelineDiffStore } from '../src/stores/timelineDiffStore'

export function mountTimelineDiffProgressFixture() {
  const host = document.createElement('div')
  document.body.append(host)
  createRoot(host).render(
    <>
      <TimelineDiffControls onOpenReview={() => {}} />
      <TimelineDiffLane duration={10} pixelsPerSecond={160} />
    </>,
  )
}
