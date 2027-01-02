# User guide

[README](../README.en.md) · [日本語](user-guide.md) · [Analysis reference](analysis-reference.md#english)

Place images or videos on Track A and Track B to review them together. This guide covers preparation,
playback, editing, analysis, project storage, and exports. Names in code formatting match the interface.

## Prepare media

Import through file selection, drag and drop, image paste, or URL. Local files use a
browser reference without copying the complete file. Keep the original file available during comparison. URL import connects directly to the entered URL;
other local media already loaded into DualView is not sent there.

Removing a source, clearing the media list, or creating/loading a project invalidates affected imports
and retries. Their late results cannot add media or clips. Unused object URLs and decoding resources
are released. Closing the URL import dialog cancels its request.

## Comparison modes

| Mode          | Key | Use                                                                    |
| ------------- | --- | ---------------------------------------------------------------------- |
| Slider        | `1` | Move a boundary to reveal A or B                                       |
| Side by Side  | `2` | Display synchronized sources together                                  |
| Difference    | `3` | Inspect differences, color, and structure with WebGL                   |
| Audio QA      | `4` | Review audio embedded in the current videos                            |
| Split Screen  | —   | Use a multi-panel layout                                               |
| Quad View     | —   | Compare in four panels                                                 |
| Blend Modes   | —   | Composite with Difference, Overlay, Multiply, Screen, and other blends |
| Flicker       | —   | Alternate A/B rapidly                                                  |
| Heatmap       | —   | Visualize pixel and alpha differences                                  |
| Radial Loupe  | —   | Magnify a circular comparison area                                     |
| Grid Tile     | —   | Alternate sources in a checkerboard                                    |
| Morphological | —   | Inspect differences with morphological operations                      |

Pixel inspection, loupe, SSIM/PSNR, and Delta E provide additional ways to inspect detail. Toggle
scopes with `G`: Histogram shows RGB/luma distributions, Color Wheel shows chrominance, and Gamut
Warning highlights out-of-gamut pixels. See the [analysis reference](analysis-reference.md#english)
for WebGL categories and limitations.

## Playback and alignment

Opening a video onto the timeline fits the clips through the latest endpoint in the visible width.
You can zoom in or out after opening the video.

Transport controls share one playback clock. Repeated `J` or `L` presses select 1×, 2×, 4×, then 8× in
that direction. `Space` pauses/resumes without changing direction; `K` stops and restores 1× forward.
Selecting a speed also selects forward playback. Reverse shuttle is silent because reverse audio is
not synthesized.

Use `←`/`→` to step frames when paused or seek one second when playing. Add `Shift` to seek five
seconds. `Home` goes to the start; `End` stops on the final timeline frame. Set loop boundaries with
`I`/`O`; loops wrap in either direction. Paused seeks and marker jumps refresh native and ProRes frames.

## Edit clips

Align source timing with clip placement and trim points. Clips can be split, duplicated, copied, and
pasted. Constant playback speed and reverse settings survive these edits. Ripple editing moves later
clips on the same track when a clip's duration changes.

Replacing media preserves the clip position and source trim in-point, then uses the replacement's
remaining duration. If the replacement ends before that in-point, DualView explains the problem and
retains the previous edit.

### Keyframes

Saved projects can contain keyframes. Duplicate and paste retain relative times and interpolation;
end trims and keep-left edits retain keyframes outside the remaining interval. Undo/Redo restores them
with the clip.

Splitting, trimming the start, and keeping only the right side are unavailable for keyframed clips
because the time-remapping contract is undefined. Those operations explain the restriction and retain
the data.

### Filmstrips

Thumbnail extraction runs for one source at a time.

The timeline samples at one-second intervals, up to 60 thumbnails. Extraction continues through clip
moves, trims, and view toggles. Matching media/settings reuse extracted frames; failed extraction falls
back to ordinary thumbnails. Removing or replacing media discards pending extraction and cached results.

For 4K H.264 clips of at least 60 seconds, DualView reads thumbnails in time order
to reduce interference with playback and seeking. If this is unsupported or stops working, it seeks
to the remaining frames using the browser’s video element.

ProRes thumbnails depend on native
browser support, independently of the ProRes decoder used for the comparison preview.

## Find differences

### Timeline analysis

The first analysis starts automatically once both tracks have supported videos. Use `Analyze` in the
timeline to run it again. Click the difference lane to seek, or use its previous/next controls to visit
highlighted intervals. Adjust thresholds and resolution as needed.

For ProRes pairs eligible for parallel analysis, the overview and full scan start together.
For eligible H.264 pairs at least 60 seconds long with matching dimensions (3840×2160 or 4096×2160), keyframes get a head start of up
to one second. If the browser reports at least eight logical processors, DualView adjusts sampling
between keyframes based on the speed of the full scan. As the scan nears completion, sampling
stops and the scan continues through every frame. In other cases, sampling stops when the scan
starts. The overview covers up to 300 points and can miss even a one-second change.
Wait for the full scan to finish before deciding that the videos match.

Open **Review** in the sidebar to inspect differences alongside the preview. **All** shows candidates and confirmed intervals in time order. Select a row to pause at the sample or at the peak of the interval. If a thumbnail is unavailable, you can still inspect the video. Earlier results can arrive without displacing the selected row.

Use **Start review** or **Review** on the timeline to open the same panel. The top bar shows scan progress. The lower bar shows reviewed and held intervals. The timeline also shows the number reviewed out of all confirmed intervals. Candidates are counted separately.

When cached thumbnails are available, **Preview** shows A, B and the difference mask while both frames load. When either video is ProRes, the preview closes as soon as both frames are ready. Highlight boxes may appear a moment later. Check fine details on the original frames. Seeking elsewhere or starting playback dismisses the preview. It also closes after about 3.6 seconds if the frames are unavailable. **Split Screen** supports this preview with both videos loaded. **Quad View**, which uses independently assigned sources, and modes without both videos do not show the preview.

- With the list focused, press ↑ or ↓ to select a row. Candidates cannot be marked until the full scan reaches them.
- Select a confirmed interval and choose **Loop ±0.5 s** or press Space in the list. Playback repeats with half a second of context on either side, clipped to the timeline. **Stop loop**, Space in the list, or Escape returns to your selection. Selecting another row or closing the panel stops playback. If the scan changes the interval boundaries, playback stops and returns to the selected frame. Your normal loop points are preserved.
- Press Enter (Review & next) or Shift+Enter (Hold) to mark the interval and move to the next unreviewed interval, wrapping around at the end. Use Reopen to undo a decision.
- Filter by **To review** or **Held**. In Held, navigation advances to the next held interval. Green and orange marks along the bottom of the lane indicate reviewed and held intervals respectively.

The list preloads the next two available sets of A, B and mask thumbnails in review order. It uses existing thumbnails without decoding more video.

### Resume a review and share held intervals

DualView saves decisions and hold comments per project in this browser. Reopen the same project, relink media if needed and compare with the same settings. As the scan progresses, decisions return for intervals with matching boundaries, peak time and difference rate. The review total counts confirmed highlights only. Extended or merged intervals need another review.

- Use the speech bubble (**Hold and comment**) to hold the current interval and type a note. Select it in **Held** to edit the note. Marking it reviewed or using **Reopen** removes its comment.
- **CSV** exports all currently confirmed held intervals in chronological order, regardless of the filter. It includes start, end and peak times in seconds, peak difference percentage and comments. Comments that could be read as formulas receive a leading `'`.
- Each project retains the last comparison you edited. Recording a decision or comment with different media, clips, resolution or thresholds replaces the previous record. Deleting the project or clearing site data removes the record. Copies and `.dualview` files do not include it.
- If Review shows a storage warning, export held intervals to CSV before leaving the page.

Open the Differences list to see each highlighted interval's start, duration, peak difference,
and the A, B, and difference mask thumbnails at the peak frame. Compared intervals appear during
analysis. A mask pixel is white if its source area contains any difference, and black if the entire area matches.
Select an interval or focus it with Tab and press Enter to pause at its peak frame. Previous and next also pause playback. Reopen the list at that frame to return to the corresponding row. Check scan progress for partial results and open Legend for the lane colors. Missing thumbnails
load when their page is displayed, including after threshold changes.

A dedicated Worker maps encoded frame timestamps through clip trims, playback speed, and reverse
playback, then decodes and compares them with Mediabunny. This includes ProRes and does not seek or pause
the shared preview. Image clips are not supported by this video-frame analysis.

DualView reads ahead when possible during forward ProRes playback, frame stepping and analysis.
When a comparison includes ProRes, playback and seeking take priority over analysis. Analysis
automatically returns to its usual pace when you stop interacting with the preview.

At standard analysis resolution, a timeline of at least 60 seconds with one 4K H.264 clip on each
track also shows `Preview priority` while playing or seeking. Analysis pauses during playback and
resumes automatically when you stop.

At standard resolution, DualView automatically compares up to two sections in parallel when each track
has one unedited video with matching frame times and a duration of at least 10 seconds.
Both videos must be H.264 or both must be ProRes.
It prioritizes the playhead at the start of analysis, seek destinations, or the beginning of the loop.
It scans forward from a safe keyframe and finishes any unscanned intervals.
Parallel processing uses more memory. If the device or keyframes are unsuitable, analysis
proceeds sequentially. The difference lane shows intervals as soon as they are compared.
Click a highlight or use the previous/next controls to inspect it.
`Scanned` shows the percentage of intervals processed. It reads `<1%` from the first result
until the scan reaches 1%. `found` counts the highlighted ranges.

Gray marks at the top of the difference lane show sampled positions. Yellow marks show
samples that meet the difference area threshold. Hover for the time and differing area or click
a mark to pause at the sampled frame. `Overview` counts likely differences and sampled points
still awaiting full comparison. Open it to pick a likely difference by time and area. When sampling
continues during the scan, the menu can also show A, B, and mask thumbnails before you seek.
If an image is unavailable, for example after a Pixel threshold change, the time and area remain
visible. The rows stay in place while the menu is open. Reopen it for new results. If most samples show
differences, check alignment, color, and timing.

Overview samples do not count toward `Scanned` or `found` and are skipped by difference navigation.
As full comparison reaches each interval, its result replaces the overview mark. The full comparison
can find single-frame differences that the overview misses. Canceling analysis clears the overview.
Hatching marks unscanned areas. Highlights stop at these gaps. Thin vertical lines mark worker
positions. Once scanning reaches a steady pace, the estimate shows minutes for waits of two
minutes or more and seconds for shorter waits. It is hidden while the preview takes priority.
On completion, the display shows elapsed time and the highlight count.

`Cancel` keeps every finished interval, including those beyond unscanned areas. With one unedited
video per track, matching frame times, and standard resolution, `Resume` appears for H.264
pairs and ProRes pairs when those results can be reused. Choose `Resume` to process the
remaining intervals or `Analyze` to start over. You can change either threshold before resuming.
Reloading the page clears the results.

Resolution changes can be staged while analysis results exist. Choose **Apply & Analyze** to
analyze at the selected resolution, **Apply & Restore** to reuse a retained result, or **Discard**
to keep the applied resolution.
When zoomed out, clicking a red mark seeks to a changed frame represented by that mark.

| Setting                       | Meaning                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Standard resolution           | Compare with a maximum long edge of 640 pixels                               |
| Full                          | Compare at source display dimensions; memory use can be substantially higher |
| Pixel threshold, default 0.10 | Difference needed to classify an individual pixel as changed                 |
| Area threshold, default 2%    | Changed-pixel proportion needed to highlight an interval                     |

Transparent pixels are compared by visible color and opacity; hidden RGB differences between two fully
transparent pixels do not count. Missing frames, A/B gaps, unsupported media, and decode errors are
separate from “no difference.” The lane also distinguishes analyzed and not-yet-analyzed intervals.

The open page retains up to five completed or resumable results, keyed by media, clip placement, and
resolution. Restore those conditions to see the matching result again. Reloading the page or
reselecting media requires a new analysis. Changes to either threshold update the highlights
immediately during and after analysis, without decoding again. The pixel threshold ranges from 0.00
to 1.00 in steps of 0.01. Values between steps round to the nearest step.

### Current-frame regions

`Slider` and `Side by Side` outline local A/B differences while paused. This is enabled by default and
can be disabled. Seeking or stepping invalidates the previous result; analysis resumes once both new
frames are ready. Playback hides the rectangles and stops this analysis path.

Double-click a rectangle to center and enlarge it, or choose **Zoom to change** to start with the first one. Use the arrows to move between changes. **1:1** shows one source pixel of A per CSS pixel. Double-click again or choose **Restore** to return to your manual zoom and position.

The detector uses the timeline analysis's pixel semantics and groups connected changed pixels into
rectangles. Sensitivity, small-region filtering, and automatic/full common-resolution analysis are
adjustable separately. The interactive SVG overlays are not included in image or video exports.

## Review embedded audio

`Audio QA` analyzes the primary audio track inside Track A/B videos. Playback follows clip placement,
trim in-points, and speed. Standalone audio import is not supported.

| Measurement            | Interpretation                                             |
| ---------------------- | ---------------------------------------------------------- |
| Integrated loudness    | Estimate for the full decoded source file                  |
| Tail 400 ms / Tail 3 s | The source's final 400 ms / 3 s, not live playhead meters  |
| Sample Peak            | Maximum decoded sample level, not standards-compliant dBTP |
| RMS                    | Root mean square level                                     |
| Phase correlation      | Stereo phase relationship                                  |
| Stereo width           | Mid/side-derived width indicator                           |

Reference targets include Spotify, YouTube, Apple Music, EBU R128 (-23 LUFS), and ATSC A/85 (-24 LUFS).
The ±1 LU indicator is a comparison aid, not certification of platform or broadcast compliance.
Analysis refuses decoded PCM estimates above 512 MiB and explains why, limiting memory pressure from
long or high-channel-count sources.

## Save and switch projects

Project edits and local file references are stored in IndexedDB; local media bytes are not copied. Reopen unavailable sources with the reconnect controls, using a file with the same name and size. Existing clips and trims are preserved. Auto-save waits 500 ms after save-relevant edits to group
writes. It includes persisted comparison, scope, export, and timeline settings, title/description/tags,
media replacements, and keyframes.

The indicator remains unsaved while newer changes are pending, shows the latest write in progress, and
reports write failures. Playback position is included in the next save for restoration. Playback ticks,
analysis progress, pointer information, and selection changes alone do not schedule writes.

If `Import` reports an invalid file or missing fields, export a fresh copy and retry. Import stops if a clip has no matching media entry or an embedded file is missing. You can relink referenced files after import. Older projects use the default values for omitted export settings.

Projects with unreadable list metadata are counted and hidden. Their stored data is left intact.

Creating or opening another project first saves outgoing edits. The current project remains available
until the destination is read and decoded. Failures retain current edits/media and appear in Projects
for retry. If switches overlap, only the latest request may become active.

Opening, creating, or deleting the active project resets Undo/Redo, selections, clip/keyframe
clipboards, and playback. Undo/Redo remains available within the current project editing session.
Projects can be duplicated or deleted; built-in and custom templates are also supported.
After deleting the active project, choose where to save your next edits. If you closed the list,
use `Open Projects` to reopen a saved project or select `New Project` to start a new one.

Duplicating or exporting the active project includes edits made up to that moment, even before autosave finishes. Other projects use their saved contents.

A `.dualview` version 2 project is JSON containing references to local media. Keep and share those
source files separately and reconnect them when opening the project. Embedded media from version 1
projects or URL/paste imports is still included. Version 1 files remain readable.
Clearing browser site data removes saved work, so export important projects before doing so.

Browser storage is separate for each browser and site. [IndexedDB follows the same-origin policy](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API#key_concepts_and_usage), so projects do not move automatically from `dualview.yukiworks432.workers.dev` to `dualview.hanayuki.xyz`. Export a `.dualview` project at the former site, import it at the current site, and reconnect the original media if requested.

## Export

Press `E` to open export settings and select the output format and source.

| Output            | Options and conditions                                                                   |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Image             | PNG/JPEG; 720p, 1080p, 4K; comparison, A only, B only; JPEG quality and clipboard copy   |
| PDF               | Comparison reports, including the current decoded ProRes frame                           |
| Video/GIF         | MP4/WebM/GIF; 720p, 1080p, 4K; 24/30/60 fps; Low/Medium/High; comparison, A only, B only |
| Transition/stitch | WebGL transitions and composed comparison sequences                                      |

Animated video/GIF, transition, and stitch exports require browser-native video decoding. ProRes is
rejected on these paths rather than exporting stale or incorrect frames. MP4 requires `VideoEncoder`;
MP4 and GIF do not require WebM support. GIF uses the bundled local encoding Worker.

Sweeps affect only the exported video or GIF. The comparison slider stays where you set it, even if you cancel the export.

Use `Cancel` to stop an animated export. Cancellation and failure release resources before another
export starts. Borrowed preview videos return to their paused position. See the
[transition and sweep reference](analysis-reference.md#transitions) for effect families.

## Shortcuts

### Timeline controls (After Effects defaults)

Click or Tab into the timeline to activate its shortcuts. Inputs, IME composition and dialogs retain ownership of typing. Viewer shortcuts listed below apply when the comparison viewer is active.

| Input                         | Action                                                                       |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Wheel / Shift+wheel           | Vertical / horizontal scrolling                                              |
| Alt+wheel                     | Zoom around the pointer time                                                 |
| Middle drag / Space+left drag | Pan; tap Space to play/pause on key release                                  |
| H / V                         | Hand / selection tool                                                        |
| Ruler click or drag           | Seek; stop playback unless Alt is held                                       |
| Empty click / marquee         | Clear / replace selection; Shift adds to marquee selection                   |
| Ctrl+click / Shift+click      | Toggle / extend selection in display order                                   |
| Selected clip drag            | Move the selected clips together, retaining their tracks                     |
| Edge drag / Escape            | Trim / cancel an uncommitted edit                                            |
| Shift+drag                    | Snap to clip edges, markers, loop bounds and the playhead                    |
| PageUp / PageDown             | Back / forward one frame; Shift moves ten frames                             |
| I / O, B / N                  | Selected clip first / last frame; loop start / end                           |
| J / K                         | Previous / next visible marker or loop boundary                              |
| Ctrl+Shift+D                  | Split selected clips; without selection split unlocked clips at the playhead |
| [ / ], Alt+[ / ]              | Align / trim the first or last visible frame to the playhead                 |
| = / -, ;, Shift+;, D          | Zoom, frame/full toggle, full/previous toggle, scroll to playhead            |

Loop creation, boundary changes and clearing support Undo/Redo. Repeating an unchanged boundary does not add history. Dragging in the timeline selects clips without selecting interface text. Holding Space shows a grab cursor; panning shows a grabbing cursor.

On macOS use Command for Ctrl and Option for Alt. Existing project versions, media references and autosave remain supported. Duplication remains adjacent on the same track and paste remains at the playhead. Keyframed start-trim and split restrictions remain. Group vertical movement and simultaneous drag-trimming are outside this change. Ripple-trimming overlapping selected clips on one track is refused before changing any clip.

| Action                                      | Keys                                      |
| ------------------------------------------- | ----------------------------------------- |
| Play/pause                                  | `Space`                                   |
| Paused frame step / playing one-second seek | `←` / `→`                                 |
| Five-second seek                            | `Shift` + `←` / `→`                       |
| Reverse / stop / forward shuttle            | `J` / `K` / `L`                           |
| Start / final frame                         | `Home` / `End`                            |
| Loop in / out / clear                       | `I` / `O` / `Escape`                      |
| Add marker                                  | `M`                                       |
| Primary comparison modes                    | `1`–`4`                                   |
| Flip A/B in Difference                      | `F`                                       |
| Focus Peaking / Zebra / scopes              | `P` / `Z` / `G`                           |
| Split selected clip                         | `S`                                       |
| Keep left / right of playhead               | `Q` / `W`                                 |
| Ripple editing / snapping                   | `R` / `N`                                 |
| Delete selected clips                       | `Delete`                                  |
| Timeline / sidebar                          | `T` / `B`                                 |
| Export dialog                               | `E`                                       |
| Screenshot / metrics overlay                | `Shift` + `S` / `Shift` + `M`             |
| Undo / redo                                 | `Ctrl/⌘` + `Z` / `Ctrl/⌘` + `Shift` + `Z` |
| Save project                                | `Ctrl/⌘` + `S`                            |
| Shortcut help                               | `?`                                       |

In `Audio QA`, `A`, `B`, and `S` select Track A, Track B, and both tracks. `B` and `S` also have sidebar and clip-editing assignments; use the on-screen audio buttons to select the intended action explicitly. Inputs, dialogs, and active drags have their own key
handling; `Escape` also dismisses dialogs or cancels a drag.

## Requirements

- WebGL analysis needs WebGL 2.0.
- MP4 export needs WebCodecs `VideoEncoder`.
- Timeline difference analysis needs Worker and OffscreenCanvas.
- Native-video difference regions need `requestVideoFrameCallback`. Without it, comparison previews
  still update after loading and seeking.
- ProRes playback and timeline analysis use Mediabunny's ProRes decoder. Filmstrip and animated-export
  support follow the separate conditions described above.

Heatmap separates single-frame drawing from the playback loop and reuses input canvases and output pixel arrays. While paused, it updates only for frame, setting, or display-size changes. WebGL Split View's central
analysis uses the same sources, position, trims, speed, and reverse settings as its sides. Repeated
seeks apply the latest request after an active seek completes; gaps and waiting frames do not retain
stale analysis. Only flicker detection and the two zebra animations continuously redraw while paused.
Leaving a comparison view cancels pending drawing and releases scratch buffers.

## Implementation references

See [comparison modes](../src/config/comparisonModes.ts), [timeline state](../src/stores/timelineStore.ts),
[audio analysis](../src/lib/audio), [media import](../src/stores/mediaStore.ts), and
[filmstrip extraction](../src/lib/filmstripExtractor.ts) when checking these behaviors against code.
