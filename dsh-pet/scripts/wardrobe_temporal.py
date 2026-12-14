"""Stabilize the outfit contribution on unchanged source pixels, including across a loop."""
from dataclasses import dataclass

import cv2
import numpy as np


@dataclass
class Frame:
    x: int
    y: int
    source: np.ndarray
    desired: np.ndarray
    forward: np.ndarray | None = None
    anchors: tuple | None = None

    @property
    def extent(self):
        return self.x + self.source.shape[1], self.y + self.source.shape[0]


def overlap(current, previous):
    x = max(current.x, previous.x)
    y = max(current.y, previous.y)
    right = min(current.extent[0], previous.extent[0])
    bottom = min(current.extent[1], previous.extent[1])
    if right <= x or bottom <= y:
        return None
    return ((slice(y-current.y, bottom-current.y), slice(x-current.x, right-current.x)),
            (slice(y-previous.y, bottom-previous.y), slice(x-previous.x, right-previous.x)))


def advance(frame, previous, last):
    """Limit changes to the paint, releasing the limit at a moving edge or a new occlusion."""
    out = frame.desired.copy()
    if previous is None:
        return out
    spans = overlap(frame, previous)
    if not spans:
        return out
    dest, src = spans
    delta = cv2.absdiff(frame.source[dest], previous.source[src])
    red, green, blue, alpha = cv2.split(delta)
    motion = cv2.max(cv2.max(red, green), cv2.max(blue, alpha)).astype(np.int16)
    # Flat or stationary original material can sustain a stable color. Fast-moving
    # fingers, prop edges and silhouettes keep the current pose's original detail.
    # Release the filter on both sides of a moving stroke. Otherwise a
    # one-pixel-wide border can leave behind a row of isolated color blocks.
    nearby = cv2.GaussianBlur(motion, (3, 3), .72)
    motion = np.maximum(motion, nearby)
    limit = 7 + 7 * np.maximum(0, motion - 7)
    if frame.anchors is not None and previous.anchors is not None:
        # The bow and bodice are registered independently. During a turn
        # a printed seam slides over otherwise stationary source pixels.
        # Allow a coherent motion on that layer, not a grid of stuck pixels.
        delta = [abs(a-b) for a, b in zip(frame.anchors, previous.anchors)]
        body = int(min(280., max(0., max(delta[0], delta[1], delta[2] * .65) - 1.15) * 165.))
        crown = int(min(250., max(0., max(delta[3:]) - .14) * 136.))
        middle = int(frame.anchors[1] - frame.y - dest[0].start - 40)
        middle = max(0, min(middle, limit.shape[0]))
        if crown:
            np.maximum(limit[:middle], crown, out=limit[:middle])
        if body:
            np.maximum(limit[middle:], body, out=limit[middle:])
    limit = limit[..., None]
    anchor = last[src]
    target = out[dest]
    np.clip(target, anchor-limit, anchor+limit, out=target)
    return out


def finish_hem(native, alpha):
    """Rebuild a one-pixel antialiased contour at opaque fabric cutouts after temporal filtering."""
    cut = np.subtract(native, alpha, dtype=np.int16) > 18
    if not cut.any():
        return alpha
    near = cv2.dilate(cut.astype(np.uint8), np.ones((7, 7), np.uint8)).astype(bool)
    solid = (alpha > 96) & (alpha.astype(np.uint16) * 100 > native.astype(np.uint16) * 51)
    solid = cv2.medianBlur(solid.astype(np.uint8), 3)
    solid = cv2.morphologyEx(solid, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    _, original, sizes, _ = cv2.connectedComponentsWithStats((native > 100).astype(np.uint8))
    _, labels, parts, _ = cv2.connectedComponentsWithStats(solid)
    for label in np.flatnonzero(parts[1:, cv2.CC_STAT_AREA] < 150) + 1:
        x, y, w, h, area = parts[label]
        box = np.s_[y:y+h, x:x+w]
        piece = labels[box] == label
        if not near[box][piece].any():
            continue
        parents = original[box][piece]
        parents = parents[parents != 0]
        if len(parents) and sizes[np.bincount(parents).argmax(), cv2.CC_STAT_AREA] > max(750, 14*area):
            solid[box][piece] = 0
    edge = cv2.GaussianBlur(solid * 255, (3, 3), .59)
    # Keep the native feather on hair and particle edges that were never cut.
    repaint = near & ((np.subtract(native, alpha, dtype=np.int16) > 8) | (native > 217))
    output = alpha.copy()
    output[repaint] = np.minimum(native[repaint], edge[repaint])
    return output


class OutfitSequence:
    def __init__(self):
        self.frames = []

    def append(self, source, painted, anchors=None):
        # Store the visible source, including temporarily unpainted fabric. A
        # completely missed frame still needs its neighbors' outfit correction.
        x, y, w, h = cv2.boundingRect(cv2.compare(source[..., 3], 3, cv2.CMP_GT))
        if not w:
            x, y, w, h = 0, 0, 1, 1
        pad = 3
        x0, y0 = max(0, x-pad), max(0, y-pad)
        right, bottom = min(source.shape[1], x+w+pad), min(source.shape[0], y+h+pad)
        cut = np.s_[y0:bottom, x0:right]
        ref = source[cut].copy()
        self.frames.append(Frame(x0, y0, ref, np.subtract(painted[cut], ref, dtype=np.int16), anchors=anchors))

    def stabilize(self):
        if not self.frames:
            return
        previous = last = None
        # Warm up with the opposite endpoint. advance checks source continuity at the
        # seam as it does at every other frame. For stationary pixels these 52 steps
        # can cover more than the full 0..255 change of an individual channel.
        for frame in self.frames[-52:]:
            last = advance(frame, previous, last)
            previous = frame
        for frame in self.frames:
            last = advance(frame, previous, last)
            frame.forward = last
            previous = frame
        previous = last = None
        for frame in reversed(self.frames[:52]):
            last = advance(frame, previous, last)
            previous = frame
        for frame in reversed(self.frames):
            last = advance(frame, previous, last)
            previous = frame
            # Look both ways to remove one-frame classification errors without leaving
            # the old garment trailing behind a moving character.
            frame.desired = (frame.forward + last) // 2
            frame.forward = None

    def compose(self, index, original):
        frame = self.frames[index]
        right, bottom = frame.extent
        native = original[frame.y:bottom, frame.x:right]
        patch = np.clip(native.astype(np.int16) + frame.desired, 0, 255).astype(np.uint8)
        if not np.array_equal(native[..., 3], patch[..., 3]):
            patch[..., 3] = finish_hem(native[..., 3], np.minimum(native[..., 3], patch[..., 3]))
        result = original.copy()
        result[frame.y:bottom, frame.x:right] = patch
        return result
