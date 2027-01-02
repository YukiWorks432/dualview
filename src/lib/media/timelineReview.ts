import type { TimelineDiffSegment } from './timelineDiff'

export type ReviewMark = 'held' | 'reviewed'
export type ReviewSource = { projectId: string; signature: string }
type ReviewEntry = TimelineDiffSegment & { mark: ReviewMark; comment: string }

export interface ReviewBook {
  source: ReviewSource | null
  entries: ReadonlyMap<number, ReviewEntry>
  failed: boolean
}

const storageKey = (id: string) => 'dualview:review:v1:' + id

export function loadReview(source: ReviewSource | null, color: number, area: number): ReviewBook {
  const entries = new Map<number, ReviewEntry>()
  const book = { source, entries, failed: false }
  if (!source) return book
  try {
    const raw = localStorage.getItem(storageKey(source.projectId))
    if (!raw) return book
    const data = JSON.parse(raw)
    if (data.signature !== source.signature || data.color !== color || data.area !== area)
      return book
    for (const entry of data.entries) {
      if (
        (entry.mark === 'held' || entry.mark === 'reviewed') &&
        typeof entry.comment === 'string' &&
        Number.isFinite(entry.startTime) &&
        Number.isFinite(entry.endTime) &&
        Number.isFinite(entry.maxDifferenceTime) &&
        Number.isFinite(entry.maxDifferenceRate)
      )
        entries.set(entry.startTime, entry)
    }
    return book
  } catch {
    return { source, entries: new Map(), failed: true }
  }
}

export function deleteReview(projectId: string) {
  try {
    localStorage.removeItem(storageKey(projectId))
  } catch {
    // ブラウザの保存領域が無効でも、プロジェクト本体の削除は完了できる。
  }
}

// 再解析では後半の区間が先に届くことがある。まだ届いていない区間の記録も残す。
export function reviewMarksFor(book: ReviewBook, segments: TimelineDiffSegment[]) {
  const marks = new Map<number, ReviewMark>()
  if (book.entries.size) {
    for (const segment of segments) {
      const entry = book.entries.get(segment.startTime)
      if (
        entry &&
        entry.endTime === segment.endTime &&
        entry.maxDifferenceTime === segment.maxDifferenceTime &&
        entry.maxDifferenceRate === segment.maxDifferenceRate
      )
        marks.set(segment.startTime, entry.mark)
    }
  }
  return marks
}

export function recordReview(
  book: ReviewBook,
  color: number,
  area: number,
  interval: TimelineDiffSegment,
  mark: ReviewMark | null,
  comment: string,
): ReviewBook {
  const { source } = book
  const entries = new Map(book.entries)
  if (mark) entries.set(interval.startTime, { ...interval, mark, comment })
  else entries.delete(interval.startTime)
  if (source) {
    try {
      localStorage.setItem(
        storageKey(source.projectId),
        JSON.stringify({
          signature: source.signature,
          color,
          area,
          entries: [...entries.values()],
        }),
      )
    } catch {
      return { source, entries, failed: true }
    }
  }
  return { source, entries, failed: false }
}

export function heldReviewCsv(segments: TimelineDiffSegment[], book: ReviewBook) {
  const rows = ['start_seconds,end_seconds,peak_seconds,difference_percent,comment']
  for (const [start, mark] of reviewMarksFor(book, segments)) {
    if (mark !== 'held') continue
    const entry = book.entries.get(start)!
    // 表計算ソフトがコメントを数式として開かないよう、危険な先頭文字を保護する。
    const comment = /^[\t\r\n]|^\s*[=+@\-＝＋＠－]/u.test(entry.comment)
      ? "'" + entry.comment
      : entry.comment
    rows.push(
      [
        start,
        entry.endTime,
        entry.maxDifferenceTime,
        (entry.maxDifferenceRate * 100).toFixed(4),
        '"' + comment.replaceAll('"', '""') + '"',
      ].join(','),
    )
  }
  return new Blob(['\uFEFF', rows.join('\r\n'), '\r\n'], { type: 'text/csv;charset=utf-8' })
}
