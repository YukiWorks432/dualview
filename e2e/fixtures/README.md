# ブラウザーテストの素材

[開発ガイド](../../docs/development.md) · [English](#english)

このディレクトリには、差分解析と再生をブラウザー上で検証する短い動画を置く。
実映像の圧縮差と、結果を予測できる合成映像を使い分ける。
以下の生成コマンドは、素材を作成した際の記録。通常のテスト実行前に再生成する必要はない。

## 素材と検証する動作

| ファイル                                                 | 内容                                                               | 主な確認対象                                                            |
| -------------------------------------------------------- | ------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `quality-high.webm` / `quality-low.webm`                 | NASA映像の同じ45フレームを異なるVP9設定で圧縮                      | 実映像の圧縮ノイズと既定しきい値                                        |
| `pattern-quality-high.webm` / `pattern-quality-low.webm` | 128×72、8 fpsの`testsrc2`                                          | 細部のある合成映像の圧縮差                                              |
| `long-quality-high.webm` / `long-quality-low.webm`       | 1280×720、24 fps、4秒の`testsrc2`。96フレーム区間                  | 長辺640画素への縮小、全解像度、解析中止、拡大・スクロール後の差分レーン |
| `duration-75s-a.webm` / `duration-75s-b.webm`            | 128×72、24 fps、75秒、1,800フレーム。Bだけ30秒位置に白い1フレーム  | 長い区間と低倍率表示でも単一フレームの強調が残ること                    |
| `split-a.mp4` / `split-b.mp4`                            | 64×64、10 fps、10秒のH.264。Bの4.9〜5.2秒だけ白い3フレーム         | 5秒で分割したときの順序、欠落・重複、子Workerの起動失敗からの復帰       |
| `partition-a.mp4` / `partition-b.mp4`                    | 64×64、10 fps、30秒のH.264。Bの10秒と20秒の前後に各3フレームの差分 | 3区間の結果の順序と末尾Worker失敗時の復帰、残りの範囲での再分割         |
| `split-early-a.mp4`                                      | `split-a.mp4`のキーフレーム間隔を49枚に変更                        | 4.9秒から先行デコードして5秒で分割した場合の差分、再開                  |
| `scale-uhd.mp4`                                          | 3840×2160、2 fps、3フレーム。細線と右端の変化を含むカラーバー      | 640×360に縮小した全画素の一致                                           |
| `scale-dci.mp4`                                          | 4096×2160、2 fps、3フレーム。細線と右端の変化を含むカラーバー      | 640×338に縮小した全画素の一致                                           |
| `playback-colors.webm` / `playback-colors.mov`           | 64×64、10 fps、4秒。2秒より前は赤、以降は青                        | シーク、クリップ境界、再読み込み後の実デコード画素と音声開始時刻        |

切り替え書き出しの検査には4秒間の単色動画を使う（64×64、10 fps、無音）。赤と青を次のコマンドで作成する。

```sh
ffmpeg -f lavfi -i "color=c=red:s=64x64:r=10:d=4" -c:v libvpx-vp9 -threads 1 -crf 4 -b:v 0 -an transition-red.webm
ffmpeg -f lavfi -i "color=c=blue:s=64x64:r=10:d=4" -c:v libvpx-vp9 -threads 1 -crf 4 -b:v 0 -an transition-blue.webm
```

`playback-colors.webm`には48 kHz・440 HzのモノラルOpus音声を含む。
ProRes HQの`playback-colors.mov`は無音。ほかの小さな素材は、黒、白、1フレームだけの変化を合成したもの。

## NASA映像の出典と生成

出典はNASA SVSの[EOS - AM1 Beauty Shot](https://svs.gsfc.nasa.gov/0183)（NASA ID 183）。
4.5秒位置から1.5秒を抜き出し、640×480、約29.97 fpsの時刻情報を保っている。
NASA SVSは、各ページで別途指定がない限りコンテンツをパブリックドメインとしている。
クレジットはNASA/Goddard Space Flight Center。これらの派生素材は試験専用であり、NASAの推奨を示すものではない。

`source.mp4`は取得した元映像のローカルファイル名。ネイティブFFmpegを用い、出力先の同名ファイルを確認してから実行する。

```text
ffmpeg -ss 4.5 -i source.mp4 -t 1.5 -an -c:v libvpx-vp9 -deadline good -cpu-used 0 -crf 4 -b:v 0 -fps_mode passthrough quality-high.webm
ffmpeg -ss 4.5 -i source.mp4 -t 1.5 -an -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -crf 40 -b:v 0 -fps_mode passthrough quality-low.webm
```

## 合成素材の生成記録

128×72・8 fpsのパターンには、NASA素材と同じVP9の高画質・低画質設定を使っている。
1280×720・96フレームのパターンは次のコマンドで生成した。

```text
ffmpeg -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=4" -an -c:v libvpx-vp9 -deadline good -cpu-used 4 -crf 4 -b:v 0 -fps_mode passthrough long-quality-high.webm
ffmpeg -f lavfi -i "testsrc2=size=1280x720:rate=24:duration=4" -an -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -crf 40 -b:v 0 -fps_mode passthrough long-quality-low.webm
```

75秒の素材は、黒一色のAと、30秒位置に白い1フレームを加えたBで構成する。

```text
ffmpeg -f lavfi -i "color=c=black:s=128x72:r=24:d=75" -an -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -crf 30 -b:v 0 -fps_mode passthrough duration-75s-a.webm
ffmpeg -f lavfi -i "color=c=black:s=128x72:r=24:d=75" -vf "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,30,30.04)'" -an -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -crf 30 -b:v 0 -fps_mode passthrough duration-75s-b.webm
```

再生検証用のWebMとProRes HQ MOVは次のとおり。

```text
ffmpeg -f lavfi -i "color=c=red:s=64x64:r=10:d=4" -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=4" -vf "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,2)'" -c:v libvpx-vp9 -deadline realtime -cpu-used 8 -crf 4 -b:v 0 -c:a libopus playback-colors.webm
ffmpeg -f lavfi -i "color=c=red:s=64x64:r=10:d=4" -vf "drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,2)'" -an -c:v prores_ks -profile:v 3 -pix_fmt yuv422p10le playback-colors.mov
```

### 並列解析の境界

```bash
for side in a b; do
  filter=null
  if [ "$side" = b ]; then
    filter="drawbox=color=white:t=fill:enable='between(n,49,51)'"
  fi
  ffmpeg -f lavfi -i 'color=black:s=64x64:r=10:d=10' -vf "$filter" -an \
    -c:v libx264 -pix_fmt yuv420p -g 50 -sc_threshold 0 -bf 3 -threads 1 "split-$side.mp4"
done
```

`split-early-a.mp4`は4.9秒にキーフレームを置き、5秒にキーフレームがある`split-b.mp4`と比較する。

```bash
ffmpeg -f lavfi -i 'color=black:s=64x64:r=10:d=10' -an \
  -c:v libx264 -pix_fmt yuv420p -g 49 -sc_threshold 0 -bf 3 -threads 1 split-early-a.mp4
```

3区間の試験では同じ設定で30秒の組を作る。Bだけ10秒と20秒をまたぐ3フレームずつを白くする。

```bash
for side in a b; do
  filter=null
  if [ "$side" = b ]; then
    filter="drawbox=x=0:y=0:w=64:h=64:color=white:t=fill:enable='between(n,99,101)+between(n,199,201)'"
  fi
  ffmpeg -f lavfi -i 'color=black:s=64x64:r=10:d=30' -vf "$filter" -an \
    -c:v libx264 -pix_fmt yuv420p -g 50 -sc_threshold 0 -bf 3 -threads 1 "partition-$side.mp4"
done
```

### 4Kの縮小

```bash
ffmpeg -f lavfi -i 'smptehdbars=s=3840x2160:r=2:d=1.5' \
  -vf "drawbox=x=157:y=93:w=2579:h=1173:t=1:color=white,drawbox=x=3834:y=0:w=6:h=2160:t=fill:color=black:enable='eq(n,1)'" \
  -an -c:v libx264 -pix_fmt yuv420p -g 12 -crf 22 -bf 2 -threads 1 scale-uhd.mp4
ffmpeg -f lavfi -i 'smptehdbars=s=4096x2160:r=2:d=1.5' \
  -vf "drawbox=x=157:y=93:w=2579:h=1173:t=1:color=white,drawbox=x=4090:y=0:w=6:h=2160:t=fill:color=black:enable='eq(n,1)'" \
  -an -c:v libx264 -pix_fmt yuv420p -g 12 -crf 22 -bf 2 -threads 1 scale-dci.mp4
```

### 動画内音声の解析と取り消し

`audio-stereo.mov` は4秒、48 kHz、997 Hz、振幅0.5の逆相ステレオPCMを含む16 × 16のProRes動画です。音声QAのProRes抽出、標本ピーク、位相、再生時刻と解放を確認します。`audio-long.webm` は120秒、同じ周波数、振幅0.25の逆相ステレオOpusを含み、長尺処理中の素材差替えと待機中の取消を確認します。どちらも合成素材です。

```text
ffmpeg -f lavfi -i "color=c=black:s=16x16:r=10:d=4" -f lavfi -i "aevalsrc=0.5*sin(2*PI*997*t)|-0.5*sin(2*PI*997*t):s=48000:d=4" -c:v prores_ks -threads 1 -profile:v 0 -pix_fmt yuv422p10le -c:a pcm_f32le -t 4 audio-stereo.mov
ffmpeg -f lavfi -i "color=c=black:s=16x16:r=1:d=120" -f lavfi -i "aevalsrc=0.25*sin(2*PI*997*t)|-0.25*sin(2*PI*997*t):s=48000:d=120" -c:v libvpx-vp9 -threads 1 -deadline realtime -cpu-used 8 -crf 40 -b:v 0 -c:a libopus -b:a 64k -t 120 audio-long.webm
```

## 過去の測定記録

次の値は素材を導入した際のChromiumでの測定記録であり、性能保証や最新のテスト結果ではない。
元の記録にはブラウザー版と端末仕様が残っていないため、再現時の基準値として固定しない。

- 画素のしきい値0.10、面積のしきい値2%で、NASA素材45フレームの差分割合の最大値は0.01%だった。
- 小さい合成パターンの最大値は2.73%。既定値では強調され、面積のしきい値を5%へ上げると、再デコードせず強調が消えた。
- 1280×720・96フレームのパターンについて、あるローカル実行では`Analyze`から完了まで標準解像度7.48秒、全解像度7.47秒だった。

テストは両解像度の処理時間も記録する。映像の内容・圧縮、ブラウザー、端末が変われば差分割合や所要時間も変わる。

<h2 id="english">English: browser test media</h2>

These short videos exercise frame differences and playback. Real footage provides a compression-noise
baseline; generated clips make specific pixel changes predictable. The commands above record fixture
creation and do not need to run before an ordinary test. Use native FFmpeg; check output filenames before regenerating.

### Sources and fixture roles

`quality-high.webm` and `quality-low.webm` use the same 1.5-second excerpt from NASA SVS's
[EOS - AM1 Beauty Shot](https://svs.gsfc.nasa.gov/0183), NASA ID 183, starting at 4.5 seconds.
They retain 640×480 resolution and approximately 29.97 fps timing. NASA SVS describes its content as
public domain unless otherwise stated. Credit: NASA/Goddard Space Flight Center. These test-only
derivatives do not imply NASA endorsement. In the first command pair, `source.mp4` is the local source video.

The two VP9 settings calibrate compression noise. `pattern-quality-high.webm` and
`pattern-quality-low.webm` apply the same quality settings to a 128×72, 8 fps `testsrc2` pattern with
more pronounced artifacts. `long-quality-high.webm` and `long-quality-low.webm` use a 1280×720, 24 fps,
four-second pattern: 96 intervals for standard 640-pixel resizing, full resolution, cancellation, and
zoomed/scrolled lane tests. The second command pair generates these longer patterns.

`duration-75s-a.webm` and `duration-75s-b.webm` contain 1,800 frames at 128×72 and 24 fps. A is black;
B adds one white frame at 30 seconds. The third command pair creates this test of a one-frame highlight
remaining visible at low zoom while many later unchanged intervals share its lane pixels.

`transition-red.webm` and `transition-blue.webm` are silent, solid-color four-second videos at 64×64 and 10 fps. Their generation commands appear above.

`playback-colors.webm` and `playback-colors.mov` are 64×64, 10 fps, four-second clips: red before two
seconds, blue afterwards. WebM contains 440 Hz mono Opus audio at 48 kHz; the ProRes HQ MOV is silent.
The final command pair creates them. Tests inspect decoded pixels and audio-source timing through
seeks, clip boundaries, and reloads. Other tiny fixtures are generated black, white, or single-change clips.

`split-a.mp4` and `split-b.mp4` are 64×64 H.264 clips at 10 fps. The three white frames in B span
the 5-second keyframe. The test checks ordering and recovery when the nested worker fails.
`split-early-a.mp4` moves A’s keyframe to 4.9 seconds to test decoding ahead of the split and resuming.

`partition-a.mp4` and `partition-b.mp4` place three changed frames across each of the 10- and 20-second boundaries for three-way comparison and recovery.

`scale-uhd.mp4` has three frames of 4K color bars with a thin outline and a change at the right edge.
The test compares every RGBA value at 640×360 against Mediabunny’s CanvasSink.

`audio-stereo.mov` is a generated four-second 16×16 ProRes video with 48 kHz, 997 Hz,
amplitude-0.5 antiphase stereo PCM. It checks extraction, sample peak, phase, playback timing,
and resource release. `audio-long.webm` contains 120 seconds of antiphase stereo Opus at
the same frequency and amplitude 0.25. It exercises source replacement during long processing
and cancellation of queued work. Both are synthetic; their generation commands appear above.

### Historical measurements

These are recorded Chromium observations, not current test results or performance guarantees. The
original record did not identify the browser version or machine, so do not treat them as fixed reproduction targets.

At pixel threshold 0.10 and area threshold 2%, the maximum difference over the 45 NASA frames was 0.01%.
The small pattern peaked at 2.73%; it was highlighted at 2%, and raising the area threshold to 5%
removed that highlight without decoding again. Content and compression can require other thresholds.

The suite also logs time from `Analyze` to completion for both resolutions of the 96-frame 1280×720
pattern. One local run recorded 7.48 seconds at standard resolution and 7.47 seconds at full resolution.
Timing depends on the browser and machine.

`delayed-24fps.mp4` は、音声に対して映像が10 ms遅れて始まる24 fpsの6フレーム素材です。

```bash
ffmpeg -f lavfi -i 'testsrc2=size=64x64:rate=24:duration=0.25' \
  -f lavfi -i 'sine=sample_rate=48000:duration=0.25' \
  -vf 'settb=AVTB,setpts=PTS+10000' -enc_time_base:v 1/24000 -fps_mode passthrough \
  -c:v libx264 -threads:v 1 -c:a aac \
  -movflags frag_keyframe+delay_moov+default_base_moof -video_track_timescale 24000 delayed-24fps.mp4
```

`exact-30fps.mp4` は、29.97 fpsの `quality-high.webm` と混在させる30 fps素材です。

```bash
ffmpeg -f lavfi -i 'testsrc2=size=64x64:rate=30:duration=0.5' -an   -c:v libx264 -threads:v 1 -video_track_timescale 90000 -movflags +faststart exact-30fps.mp4
```
