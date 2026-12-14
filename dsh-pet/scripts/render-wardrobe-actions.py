"""Build each transparent action with the actual geometry of the selected outfit."""

import argparse
from concurrent.futures import ProcessPoolExecutor
from fractions import Fraction
from functools import partial
import json
import os
import shutil
from pathlib import Path
import subprocess
from uuid import uuid4

import cv2
import numpy as np
from wardrobe_rig import OutfitFrames, STYLES
from wardrobe_temporal import OutfitSequence


ROOT = Path(__file__).resolve().parents[1]
SUBPROCESS_FLAGS = 0x08004000 if os.name == "nt" else 0
cv2.setNumThreads(1)


def run_ffmpeg(*args, **kwargs):
    return subprocess.Popen([os.environ.get("DSH_PET_FFMPEG", "ffmpeg"), "-hide_banner", "-loglevel", "error", *args],
                            creationflags=SUBPROCESS_FLAGS, **kwargs)


def background_worker():
    if os.name == "nt":
        # Preserve the full-width pseudo handle on 64-bit Windows.
        from ctypes import c_void_p, windll
        process = c_void_p(windll.kernel32.GetCurrentProcess())
        if not windll.kernel32.SetPriorityClass(process, subprocess.BELOW_NORMAL_PRIORITY_CLASS):
            raise OSError("Could not set background priority for wardrobe rendering")


def video_format(source):
    if not shutil.which("ffprobe"):
        # OpenCV's FFmpeg reader exposes the encoded frame size and time base
        # on hosts that have an encoder/decoder but no separate ffprobe binary.
        capture = cv2.VideoCapture(str(source), cv2.CAP_FFMPEG)
        try:
            width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
            height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
            rate = capture.get(cv2.CAP_PROP_FPS)
            if min(width, height) <= 0 or not 0 < rate < 1000:
                raise ValueError(f"Unable to determine video format of {source}")
            return width, height, str(Fraction(rate).limit_denominator(1001000))
        finally:
            capture.release()
    probe = subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                     "stream=width,height,r_frame_rate", "-of", "json", str(source)],
                                    creationflags=SUBPROCESS_FLAGS)
    stream = json.loads(probe)["streams"][0]
    return stream["width"], stream["height"], str(Fraction(stream["r_frame_rate"]))


def render_clip(source, output, styles):
    w, h, fps = video_format(source)
    outputs = []
    def decode_source():
        return run_ffmpeg("-threads", "1", "-c:v", "libvpx-vp9", "-i", str(source), "-an", "-threads", "1",
                          "-filter_threads", "1", "-vf", "scale=iw:ih:flags=bicubic+full_chroma_int+accurate_rnd",
                          "-f", "rawvideo", "-pix_fmt", "rgba", "-", stdout=subprocess.PIPE)

    decoder = decode_source()
    sequences = [OutfitSequence() for _ in styles]
    try:
        for style in styles:
            destination = output / style / source.name
            destination.parent.mkdir(parents=True, exist_ok=True)
            temporary = destination.with_name(uuid4().hex + ".webm")
            writer = run_ffmpeg("-f", "rawvideo", "-pixel_format", "rgba", "-video_size", f"{w}x{h}",
                                "-framerate", fps, "-i", "-", "-an", "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
                                "-threads", "1", "-filter_threads", "1", "-deadline", "good", "-cpu-used", "4",
                                "-b:v", "0", "-crf", "14", "-g", "72", "-auto-alt-ref", "0", str(temporary),
                                stdin=subprocess.PIPE)
            outputs.append((destination, temporary, writer))
        dress = OutfitFrames(w, h, source.stem, source)
        frame_bytes = w * h * 4
        count = 0
        while raw := decoder.stdout.read(frame_bytes):
            if len(raw) != frame_bytes:
                raise ValueError(f"Incomplete frame in {source.name}")
            original = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 4)
            frames = dress.render(original, styles)
            for style, frame, sequence in zip(styles, frames, sequences):
                # Both dresses preserve the source silhouette exactly. The
                # pajama hem may be cut back, but can never expand outside it.
                alpha = frame[..., 3]
                original_alpha = original[..., 3]
                if style == "moon":
                    valid_alpha = not np.any(alpha > original_alpha)
                else:
                    valid_alpha = np.array_equal(alpha, original_alpha)
                if not valid_alpha:
                    raise ValueError(f"{style} exceeded the garment boundary on frame {count} in {source.name}")
                sequence.append(original, frame, dress.anchors)
            count += 1
        if decoder.wait():
            raise RuntimeError(f"Unable to decode {source.name}")
        if not count:
            raise ValueError(f"No decoded frames in {source.name}")
        for sequence in sequences:
            sequence.stabilize()
        decoder.stdout.close()
        decoder = decode_source()
        for index in range(count):
            raw = decoder.stdout.read(frame_bytes)
            if len(raw) != frame_bytes:
                raise ValueError(f"Incomplete second decode in {source.name}")
            original = np.frombuffer(raw, dtype=np.uint8).reshape(h, w, 4)
            for sequence, (_, _, writer) in zip(sequences, outputs):
                writer.stdin.write(sequence.compose(index, original).tobytes())
        if decoder.stdout.read(1) or decoder.wait():
            raise RuntimeError(f"Source frame count changed in {source.name}")
        for _, _, writer in outputs:
            writer.stdin.close()
        for _, _, writer in outputs:
            if writer.wait():
                raise RuntimeError(f"Unable to save variants of {source.name}")
        for destination, temporary, _ in outputs:
            os.replace(temporary, destination)
    finally:
        if decoder.poll() is None:
            decoder.kill()
            decoder.wait()
        for _, temporary, writer in outputs:
            if writer.poll() is None:
                writer.kill()
                writer.wait()
            temporary.unlink(missing_ok=True)
    return source.stem, count


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=ROOT / "assets" / "webm")
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--jobs", type=int, default=2)
    parser.add_argument("--style", action="append", choices=STYLES,
                        help="Render only this outfit. Repeat to select more than one.")
    parser.add_argument("--resume", action="store_true", help="Skip files already finished in this render directory.")
    parser.add_argument("actions", nargs="*")
    options = parser.parse_args()
    names = [options.source / (name + ".webm") for name in options.actions] or sorted(options.source.glob("*.webm"))
    if not names or any(not name.is_file() for name in names):
        parser.error("One or more original clips are missing.")
    styles = tuple(dict.fromkeys(options.style)) if options.style else STYLES
    if options.resume:
        names = [name for name in names if not all((options.output / style / name.name).is_file() for style in styles)]
    render = partial(render_clip, output=options.output, styles=styles)
    with ProcessPoolExecutor(max_workers=options.jobs, initializer=background_worker) as pool:
        for name, frames in pool.map(render, names):
            print(f"Rendered {name} ({frames} frames)", flush=True)


if __name__ == "__main__":
    main()
