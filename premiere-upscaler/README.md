# Faithful Upscale for Premiere Pro

A Premiere Pro panel that upscales footage (for example 1080p to 2K/1440p or 4K) **without AI and without inventing detail**. Every output pixel is calculated from the pixels around it in your footage.

Select clips, pick a size, press **Upscale**. The result is rendered to a new file, imported, and placed on the track above the original.

## Install

1. Install the panel:
   - **Mac:** double-click `install-mac.command`. If macOS refuses to open it, right-click it and choose **Open**.
   - **Windows:** double-click `install-windows.bat`.
2. Restart Premiere Pro and choose **Window > Extensions > Faithful Upscale**.
3. The panel needs **ffmpeg**, a free video tool. If it is missing, the panel shows the one line to install it:

   Mac (with [Homebrew](https://brew.sh)):

   ```bash
   brew install ffmpeg
   ```

   Windows (PowerShell):

   ```bash
   winget install Gyan.FFmpeg
   ```

   You can also download ffmpeg from [ffmpeg.org](https://ffmpeg.org/download.html) and point the panel at it with **Locate ffmpeg**.

Works with Premiere Pro 2020 (14.0) and later, on Mac and Windows.

## Use

1. Select one or more clips in the timeline (or in the Project panel).
2. Choose **2K (1440p)**, **4K** or **2x**. The shape of the picture never changes; vertical video stays vertical.
3. Optional: **Show preview** renders one frame and lets you drag between a standard resize and this one at actual pixels.
4. Press **Upscale**.

| Setting | What it does |
| --- | --- |
| Detail recovery | **Faithful** (default) restores the sharpness resizing loses and is safe for anything. **Soft footage** and **Very soft footage** are stronger, for footage that is visibly soft at 100%. **Off** is a clean resize only; use it for heavily compressed footage. |
| Process | Only the part used in the timeline (plus one second either side), or the whole source file. |
| When finished | Add above the original clip, import into a bin, or just save the file. |
| Format | ProRes 422 HQ by default; ProRes 422, ProRes 4444, DNxHR HQX, H.265 and H.264 are available. |

Good to know:

- Your original clip and file are never modified. The upscaled copy sits on the track above; delete it or undo to go back.
- A copy placed on the timeline is picture only, so existing audio is never overwritten. The original's audio keeps playing.
- The copy's Scale is set so the picture is the same size on screen as the original (200% on a 1080p clip becomes 100% on its 4K copy). Effects on the original are not copied; use **Paste Attributes** if you need them.
- Clips with speed changes are imported into the "Faithful Upscale" bin for you to place by hand.
- Files are saved in a "Faithful Upscale" folder beside your project unless you choose another folder.

## How it works, and why it does not invent detail

1. **Lanczos resampling** at 16-bit precision enlarges the frame.
2. **Consistency passes:** the enlarged frame is shrunk back to the source size and compared with the real source, and the difference is fed back in. Afterwards the result, shrunk again, reproduces your source. It cannot contain structure your footage does not imply.
3. **Halo guard:** every output pixel is limited to the range of the source pixels around it, plus a small tolerance, which removes the ringing and outlines that sharpening usually leaves on edges.

There is no neural network and no trained model anywhere in the pipeline. The honest limit of that: no method can recover detail the camera never recorded. This gives you the cleanest, sharpest version of what is really in the footage; it will not turn 1080p into true 4K.

### Measured

Real photographs were reduced by half (four different ways, to stand in for different cameras), enlarged again, and compared with the originals. Higher is closer to the truth (PSNR, dB; average of nine images).

| Method | area | bicubic | soft | lanczos |
| --- | --- | --- | --- | --- |
| Standard bicubic resize | 32.41 | 32.17 | 30.92 | 32.62 |
| Lanczos only | 33.42 | 33.21 | 31.71 | 33.67 |
| **Faithful (default)** | **33.82** | **33.99** | **32.57** | **33.94** |
| Soft footage | 33.50 | 33.94 | 32.95 | 33.48 |
| Very soft footage | 32.06 | 32.81 | 33.60 | 31.61 |

The default beats the standard resize by 1.3 to 1.8 dB in every case here (1.2 to 2.9 dB at 1080p to 1440p). The stronger settings only help when the source really is soft, which is why they are not the default.

On footage that has been **heavily compressed** the picture is different: sharpening of any kind also sharpens compression noise. In a test with a compressed moving source, Faithful was level with a standard resize at good quality and 0.2 dB behind it at low quality. For that kind of footage choose **Off**.

## Speed

Rendering is done on the processor, not in real time. On a 4-core test machine 1080p to 4K ProRes ran at about 4 frames per second with the default setting; a current workstation will be several times faster.

## What has and has not been tested

Tested automatically (`node --test test/*.test.js`, needs ffmpeg; the panel test also needs Playwright):

- the engine end to end: sizes, frame-exact trimming, audio, timecode, colour labels, cancel, accuracy against ground truth, no halos on hard edges;
- the panel in a real browser, driving the real engine;
- the Premiere script's logic, against a stand-in for Premiere.

**Not tested: inside Premiere Pro itself.** This was built on a machine without Premiere. The parts that talk to Premiere (reading the selection, importing, placing on the track above, matching Scale) follow Adobe's scripting documentation and samples but have not been run in the real application. If something misbehaves there, the rendered file is still saved in the output folder and can be imported by hand.

## Command line

The same engine works without Premiere:

```bash
node extension/engine/cli.js input.mp4 --target 4k --detail faithful --codec prores_hq
```

Run it with `--help` for all options.

## Layout

- `extension/` is the panel that gets installed: `CSXS/manifest.xml`, `index.html`, `js/panel.js`, `host/host.jsx` (runs inside Premiere), `engine/engine.js` (builds and runs the ffmpeg job).
- `test/` holds the automated tests.

Adobe plans to retire this kind of panel (CEP) in favour of a newer system (UXP) over the next couple of years. The newer system cannot yet run an external video tool without compiled code, which is why this uses CEP.
