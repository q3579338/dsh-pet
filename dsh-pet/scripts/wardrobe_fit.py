"""Fit wardrobe artwork to the fabric and occlusion already drawn in each frame."""

from dataclasses import dataclass

import cv2
import numpy as np


def feather(start, end, values):
    return np.clip((values - start) / (end - start), 0., 1.)


def coherent_region(mask, min_area, kernel=5):
    """Fill interior details of contiguous fabric or a solid prop."""
    closed = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((kernel, kernel), np.uint8))
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    mask = np.zeros_like(closed)
    for contour in contours:
        if cv2.contourArea(contour) >= min_area:
            cv2.drawContours(mask, [contour], 0, 1, cv2.FILLED)
    return cv2.GaussianBlur(mask.astype(np.float32), (5, 5), 0.)


@dataclass
class FramePose:
    x: np.ndarray
    y: np.ndarray
    u: np.ndarray
    v: np.ndarray
    face_x: float
    chin: float
    scale: float
    facing: float
    seated: float
    falling: float
    scalp_x: float
    scalp_y: float
    front: float
    device: np.ndarray | None = None


def cloth_texture(texture, x, y, style):
    sample = cv2.remap(texture, x.astype(np.float32), y.astype(np.float32), cv2.INTER_CUBIC)
    alpha = np.clip(sample[..., 3], 0., 1.)
    rgb = sample[..., :3] / np.maximum(alpha[..., None], .002) * 255.
    red, green, blue = rgb.transpose(2, 0, 1)
    # Keep the garment color keys. The atlas cut includes a small overlap
    # around the shoulders where the reference hair touches the cloth.
    if style == "midnight":
        fabric = feather(29., 12., red - green) * feather(48., 26., blue - red)
    elif style == "cafe":
        teal = feather(34., 15., blue - green) * feather(9., 28., green - red)
        fabric = np.maximum(teal, feather(54., 22., blue - red))
    else:
        fabric = feather(26., 8., green - red)
    # The blue whale on the apron belongs to the print. The hair exclusion
    # applies only at the outside of the pattern.
    in_print = (y > 205.) & (np.abs(x - 135.) < 39.)
    return rgb, np.where(in_print, alpha, alpha * fabric)


# These standing poses are lit by warm paper, lanterns or festival effects.
# Reflected color makes the white apron almost the same shade as a hand.
FESTIVAL = frozenset(("放孔明灯", "收红包", "舞狮头", "写福字"))


def skin_matte(rgb, opacity, xx, yy, face_x, chin, scale, falling, warm_lace=False):
    """Retain the face between skin highlights, plus the visible fingers and knees."""
    r, g, b = rgb.transpose(2, 0, 1)
    skin = ((opacity > .59) & (r > 145.) & (g > 116.) & (r-g > 11.) &
            (r-b > 16.) & (g-b > 2.) & (g-b < 59.))
    kernel = np.ones((5, 5), np.uint8)
    face_region = ((np.abs(xx-face_x) < 71.*scale) & (yy > chin-76.*scale) &
                   (yy < chin+(24.+58.*falling)*scale))
    face = cv2.morphologyEx((skin & face_region).astype(np.uint8), cv2.MORPH_CLOSE, kernel)
    faces, _ = cv2.findContours(face, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    faces = [shape for shape in faces if cv2.contourArea(shape) > 130.*scale**2]
    mask = np.zeros_like(face)
    if faces:
        primary = max(faces, key=cv2.contourArea)
        cv2.drawContours(mask, [cv2.convexHull(primary)], 0, 1, cv2.FILLED)
        face_margin = cv2.dilate(mask, np.ones((19, 19), np.uint8))
        for part in faces:
            points = part[:, 0]
            if np.any(face_margin[points[:, 1], points[:, 0]]):
                cv2.drawContours(mask, [cv2.convexHull(part)], 0, 1, cv2.FILLED)

    # A bridge in the closed face mask can catch the old shoulder straps.
    # Keep the face intact above the chin, including portraits in profile.
    if falling < .15:
        warm_support = cv2.dilate(skin.astype(np.uint8), np.ones((7, 7), np.uint8))
        mask[(yy > chin + 2.*scale) & (warm_support == 0)] = 0

    # Fingers in the shadow of a cuff can be almost as cool as the lace.
    # Grow from warm skin into the adjoining highlights, not across the bib.
    near_body = (yy > chin-5.*scale) & (yy < chin+56.*scale)
    pale = (near_body & (opacity > .60) & (r > 153.) & (g > 123.) &
            (r-g >= 11.) & (r-b > -3.) & (g-b > -16.) & (r-b < 65.))
    if warm_lace:
        pale &= (r-g >= 15.) & (r-b >= 8.)
    fingers = cv2.morphologyEx(pale.astype(np.uint8), cv2.MORPH_CLOSE, kernel)
    fingers = cv2.morphologyEx(fingers, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    _, parts, boxes, _ = cv2.connectedComponentsWithStats(fingers)
    for index, (x, y, w, h, area) in enumerate(boxes[1:], 1):
        if area < 17.*scale**2 or max(w, h) > 63.*scale or min(w, h) < 3.*scale:
            continue
        if warm_lace and (area > 760.*scale**2 or min(w, h) > 31.*scale):
            continue
        bounds = np.s_[y:y+h, x:x+w]
        patch = parts[bounds] == index
        warm = ((r[bounds] - g[bounds] >= 14.) & (r[bounds] - b[bounds] >= 10.) &
                (r[bounds] > 201.) & (g[bounds] > 162.))
        if warm_lace:
            # Lantern spill on ivory has subtle pink edges. A real fingertip
            # still has a warmer core even when the cuff is in shadow.
            warm &= (r[bounds]-g[bounds] >= 21.) & (r[bounds]-b[bounds] >= 20.)
        small_outer = area < 46.*scale**2 and abs(xx[y, x] + w*.5 - face_x) > 32.*scale
        if np.count_nonzero(patch & warm) < max(6. if small_outer else 9., .19 * area):
            continue
        # The two hands can touch, but the old blue apron in between them
        # must not be restored with the hand highlights. Grow only a couple
        # of pixels from an actual warm core, never across the whole hull.
        seeds = (patch & warm).astype(np.uint8)
        seeds = cv2.medianBlur(seeds, 3)
        patch_mask = cv2.dilate(seeds, kernel)
        mask[bounds] |= patch_mask
    return cv2.GaussianBlur(cv2.dilate(mask, np.ones((3, 3), np.uint8)).astype(np.float32), (3, 3), .65)


def foreground_matte(action, rgb, opacity, u, v, xx, yy, face_x, chin, scale):
    r, g, b = rgb.transpose(2, 0, 1)
    matte = np.zeros_like(opacity)
    if "玩游戏" in action:
        # The controller is a small, nearly neutral dark object below the
        # wrists. Neither the navy bodice nor the white apron is a screen.
        console = ((opacity > .75) & (np.abs(r-g) < 12.) & (b-g < 15.) &
                   (b-g > -9.) & (g < 111.) & (v > .12))
        matte = coherent_region(console, 115. * scale**2, 5)
    if action in FESTIVAL:
        # Keep a hand-held object opaque even when a shoulder or a bow
        # intersects its screen position. Ignore the tiny gold skirt stitches.
        warm = ((opacity > .70) & (r-b > 35.) & (r-g > 13.) & (g > 32.) &
                (yy > chin-65.*scale) & (v < .90))
        matte = coherent_region(warm, 115.*scale**2, 5)
    if action == "吃西瓜":
        fruit = (opacity > .75) & ((r-b > 47.) | (g-b > 43.)) & (yy > chin-45.*scale)
        matte = coherent_region(fruit, 125.*scale**2, 7)
    if any(part in action for part in ("蓝鲸", "泡泡", "忙碌点按", "敲击桌面", "水枪")):
        cyan = (g - r > 7.) & (b > 151.) & (g > 129.) & (b - g < 47.) & (opacity > .28)
        matte = np.maximum(matte, coherent_region(cyan, 38. * scale**2))
    if action in ("写福字", "工作状态-清点归档"):
        page = ((r > 151.) & (g > 142.) & (b > 110.) & (opacity > .66) &
                (np.abs(u) < 67.) & (v > .10) & (v < 1.02) & (np.abs(r-g) < 29.))
        if action == "写福字":
            page &= (r-b > 9.) & (v > .22)
        else:
            page &= (v < .62) & (b > r-21.)
        # Fill across ink and printed lines so an opaque page never shares
        # the fabric treatment of the dress behind it.
        matte = np.maximum(matte, coherent_region(page, 395. * scale**2, 9))
    if action == "轻快记录":
        book = ((g-r > 5.) & (b-g > -15.) & (b-g < 24.) & (g > 84.) &
                (opacity > .69) & (np.abs(u) < 66.) & (v > .09) & (v < .67))
        cover = coherent_region(book, 225. * scale**2, 9)
        matte = np.maximum(matte, cv2.dilate(cover, np.ones((9, 9), np.uint8)))
    if action in ("吃白饭", "吃饭·碗饭", "吃长寿面", "吃汤圆", "吃饺子", "吃年糕"):
        dish = ((r > 141.) & (g > 134.) & (b > 108.) & (np.abs(r-g) < 32.) &
                (opacity > .67) & (np.abs(u) < 107.))
        if action == "吃年糕":
            dish &= (v > .18) & (v < .85) & (u > 28.)
        elif action == "吃饺子":
            dish &= ((v < .33) | ((v > .76) & (u < -31.))) & (v > .035)
        else:
            deepest = .35 if action in ("吃白饭", "吃饭·碗饭") else .57
            dish &= (v > .02) & (v < deepest)
        platter = coherent_region(dish, 255. * scale**2, 9)
        if action == "吃年糕":
            platter *= feather(15., 32., u)
        matte = np.maximum(matte, cv2.dilate(platter, np.ones((11, 11), np.uint8)))
    if action.startswith("余额-"):
        bag = ((r > 143.) & (g > 101.) & (r-b > 23.) & (g-b > 12.) &
               (v > .055) & (v < .86) & (np.abs(u) < 78.) & (opacity > .65))
        pouch = coherent_region(bag, 195. * scale**2, 9)
        matte = np.maximum(matte, cv2.dilate(pouch, np.ones((7, 7), np.uint8)))
    if action == "变鸽子":
        band = ((r - g > 10.) & (b - r > 12.) & (g > 35.) &
                (np.abs(u) < 53.) & (v > .15) & (v < .82) & (opacity > .75))
        hat_band = coherent_region(band, 72. * scale**2, 7)
        if np.any(hat_band > .5):
            # Expand around the ribbon of the magician's hat. Keep the black
            # brim and crown ahead of the dress's bodice and ribbon.
            near_hat = cv2.dilate(hat_band, np.ones((43, 17), np.uint8))
            matte = np.maximum(matte, near_hat * feather(.94, .78, v))
    return cv2.dilate(matte, np.ones((5, 5), np.uint8))


PATTERN = {
    # Reference garment center, neckline, waist, soles, pose waist, and width.
    "midnight": (135., 201., 250., 378., .30, .90),
    "cafe": (137., 205., 253., 378., .31, .93),
    "moon": (135., 195., 285., 379., .52, .88),
}


def garment_palette(style, luma, lace, u, v, centered):
    if style == "midnight":
        value = np.minimum(7. + .56 * luma, 25. + .143 * luma)
        return np.stack([value + 1., value - 1., value + 9.], axis=-1)

    if style == "cafe":
        shade = feather(15., 146., luma)
        caramel = np.stack([37. + shade*158., 23. + shade*113., 19. + shade*79.], axis=-1)
        cream = np.stack([120. + shade*132., 83. + shade*157., 58. + shade*158.], axis=-1)
        sleeve = feather(24., 39., np.abs(u)) * feather(.52, .33, v) * feather(.07, .17, v)
        accent = np.maximum(lace, .88 * sleeve * centered)
        return caramel + (cream - caramel) * accent[..., None]

    shade = feather(12., 111., luma)
    violet = np.stack([44. + shade*155., 36. + shade*141., 65. + shade*154.], axis=-1)
    edge = np.stack([147. + shade*70., 125. + shade*72., 173. + shade*56.], axis=-1)
    return violet + (edge - violet) * lace[..., None]


def accessory_palette(style, luma):
    if style == "midnight":
        satin = 22. + luma * .136
        return np.stack([satin + 1., satin - 1., satin + 8.], axis=-1)
    if style == "cafe":
        return np.stack([luma*1.04 + 16., luma*.98 + 9., luma*.87 + 7.], axis=-1)
    # Dark, blue-violet silk under the crescent; preserve the original outline.
    value = luma * .18
    return np.stack([19. + value, 24. + value, 60. + value], axis=-1)


def snowball_guard(rgb, opacity, yy, chin, scale):
    # Snow is a smooth bright surface. The ornate apron has many small white
    # highlights but is substantially darker between them.
    red, green, blue = rgb.transpose(2, 0, 1)
    white = ((opacity > .67) & (green > 205.) & (red > 204.) & (blue > 207.) &
             (np.abs(green-red) < 12.) & (np.abs(blue-red) < 22.) & (yy > chin-55.*scale))
    closed = cv2.morphologyEx(white.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    _, labels, stats, _ = cv2.connectedComponentsWithStats(closed)
    seeds = np.zeros_like(closed)
    for i, (x, y, w, h, area) in enumerate(stats[1:], 1):
        if area < 230.*scale**2 or not .45 < w/h < 2.6:
            continue
        box = np.s_[y:y+h, x:x+w]
        part = labels[box] == i
        if white[box][part].mean() > .73 and (red[box][part] > 225.).mean() > .36:
            seeds[box][part] = 1
    nearby = cv2.dilate(seeds, np.ones((17, 17), np.uint8))
    shadow = ((opacity > .47) & (red > 139.) & (green > 142.) &
              (np.abs(green-red) < 21.) & (np.abs(blue-red) < 41.))
    snow = coherent_region((nearby != 0) & shadow, 150.*scale**2, 5)
    # Pick up the brown twig emerging from the side of a white snowball.
    brown = ((red > green+5.) & (red > blue+12.) & (red < 180.) & (green > 26.) &
             (opacity > .68) & (yy > chin-28.*scale))
    twigs = cv2.morphologyEx(brown.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    near_snow = cv2.dilate(snow, np.ones((13, 13), np.uint8))
    contours, _ = cv2.findContours(twigs, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    for twig in contours:
        x, y, w, h = cv2.boundingRect(twig)
        if min(w, h) < 5.*scale or max(w, h) > 65.*scale or cv2.contourArea(twig) < 37.*scale**2:
            continue
        if np.max(near_snow[y:y+h, x:x+w]) > .8:
            cv2.drawContours(snow, [twig], 0, 1., 3)
            cv2.drawContours(snow, [twig], 0, 1., cv2.FILLED)
    return snow


def hotpot_guard(rgb, opacity, u, v, scale):
    red, green, blue = rgb.transpose(2, 0, 1)
    metal = ((red > 85.) & (red-green > 11.) & (red-blue > 29.) & (green-blue > 7.) &
             (np.abs(u) < 136.) & (v > -.12) & (v < 1.5) & (opacity > .55))
    closed = cv2.morphologyEx(metal.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    mask = np.zeros_like(closed)
    for contour in contours:
        _, _, w, h = cv2.boundingRect(contour)
        if w > 36.*scale and h > 25.*scale and cv2.contourArea(contour) > 750.*scale**2:
            cv2.drawContours(mask, [cv2.convexHull(contour)], 0, 1, cv2.FILLED)
    rim = cv2.dilate(mask, np.ones((7, 7), np.uint8))
    return cv2.GaussianBlur(rim.astype(np.float32), (3, 3), 0.)


def screen_guard(rgb, opacity, u, v, scale):
    """Keep the entire laptop lid ahead of the clothes, including dark code and its rim."""
    red, green, blue = rgb.transpose(2, 0, 1)
    slate = ((green > 54.) & (green < 169.) & (red > 54.) & (np.abs(red-green) < 18.) &
             (blue-green > -5.) & (blue-green < 37.) & (np.abs(u) < 112.) &
             (v > -.21) & (v < .87) & (opacity > .70))
    flat = cv2.morphologyEx(slate.astype(np.uint8), cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    flat = cv2.morphologyEx(flat, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    contours, _ = cv2.findContours(flat, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    mask = np.zeros_like(flat)
    for contour in contours:
        _, _, width, height = cv2.boundingRect(contour)
        area = cv2.contourArea(contour)
        if area < 700. * scale**2 or not 1.05 < width / height < 3.15 or area < .48 * width * height:
            continue
        cv2.drawContours(mask, [cv2.convexHull(contour)], 0, 1, cv2.FILLED)
    # Include the bezel and the edge of the folding base below the screen.
    rim = cv2.dilate(mask, np.ones((17, 15), np.uint8), anchor=(7, 12))
    return cv2.GaussianBlur(rim.astype(np.float32), (3, 3), 0.)


def pajama_outline(opacity, u, v, protection, scale, seated, falling):
    """Keep two trouser legs throughout a shot. The outer hem follows the pose continuously."""
    # Only remove material outwards from the pants. Using a continuous row profile
    # avoids switching the whole skirt back on when feet touch or a hand crosses a hem.
    lengths = [.29, .41, .53, .68, .83, .93, 1.02]
    widths = [78., 58., 45., 39., 37., 38., 42.]
    width = np.interp(v, lengths, widths).astype(np.float32)
    width += 11. * seated + 17. * falling
    outside = feather(-1., 2.0, np.abs(u) - width)
    hem = feather(.31 + .09 * seated, .42 + .10 * seated, v) * feather(1.04, .95, v)
    hem *= feather(98., 70., np.abs(u))
    # Transparent wisps bordering the original hair, arms and held objects
    # remain in front, including the outline on the dark side of the hair.
    extent = max(3, (round(4. * scale) // 2) * 2 + 1)
    guard = cv2.morphologyEx(protection, cv2.MORPH_CLOSE, np.ones((extent, extent), np.uint8))
    guard = cv2.dilate(guard, np.ones((3, 3), np.uint8))
    fitted = opacity * (1. - outside * hem * (1. - guard))
    # The vintage skirt often has detached-looking lace after trimming. Only
    # remove small new islands split off the original body by this very cut.
    # Existing particles and small objects have their own source components.
    src_solid = (opacity > .38).astype(np.uint8)
    solid = (fitted > .38).astype(np.uint8)
    if np.array_equal(src_solid, solid):
        return fitted
    _, original, sizes, _ = cv2.connectedComponentsWithStats(src_solid)
    _, current, parts, _ = cv2.connectedComponentsWithStats(solid)
    small = np.flatnonzero(parts[1:, cv2.CC_STAT_AREA] < 150. * scale**2) + 1
    if not len(small):
        return fitted
    cut = cv2.dilate((src_solid > solid).astype(np.uint8), np.ones((5, 5), np.uint8))
    touched = np.unique(current[cut != 0])
    candidates = np.intersect1d(small, touched)
    scraps = np.zeros_like(solid)
    for label in candidates:
        x, y, w, h, area = parts[label]
        box = np.s_[y:y+h, x:x+w]
        piece = current[box] == label
        parent = int(original[box][piece][0])
        if sizes[parent, cv2.CC_STAT_AREA] > max(area * 14, 750. * scale**2):
            scraps[box][piece] = 1
    if np.any(scraps):
        fringe = cv2.dilate(scraps, np.ones((5, 5), np.uint8))
        fitted[(fringe != 0) & ((solid == 0) | (scraps != 0))] = 0.
    return fitted


def clean_lines(rgb, opacity):
    """Recover narrow ink strokes lost to the two video color conversions."""
    image = np.rint(np.clip(rgb, 0., 255.)).astype(np.uint8)
    luma = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
    base = cv2.GaussianBlur(luma, (5, 5), .86)
    detail = np.subtract(luma, base, dtype=np.int16)
    # Modest luma-only contrast on solid interiors; avoid outlining transparency,
    # magnifying codec noise on flat fills, or sharpening the chroma grid.
    weight = feather(2., 10., np.abs(detail).astype(np.float32))
    weight *= feather(.75, 1., cv2.erode(opacity, np.ones((3, 3), np.uint8)))
    gain = np.rint(np.clip(.40 * detail, -12., 12.) * weight).astype(np.int16)
    return np.clip(image.astype(np.int16) + gain[..., None], 0, 255).astype(np.uint8)


def solid_fabric(values):
    """Close subpixel gaps in the mask while keeping the print itself sharp."""
    mask = np.clip(values * 255., 0., 255.).astype(np.uint8)
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    mask = cv2.medianBlur(mask, 3)
    return cv2.GaussianBlur(mask, (3, 3), .64).astype(np.float32) / 255.


def paint_outfits(region, pose, rigs, styles, action):
    """Preserve source silhouette, joints, and stacking when applying each outfit."""
    xx, yy, u, v = pose.x, pose.y, pose.u, pose.v
    face_x, chin, scale = pose.face_x, pose.chin, pose.scale
    facing, seated, falling = pose.facing, pose.seated, pose.falling
    rgb = region[..., :3].astype(np.float32)
    r, g, b = rgb.transpose(2, 0, 1)
    opacity = region[..., 3].astype(np.float32) / 255.
    visible = feather(.025, .44, opacity)
    luma = r * .213 + g * .715 + b * .072
    neutral = feather(31., 12., np.abs(r - g)) * feather(42., 20., np.abs(b - g))
    skin = feather(9., 22., r - g) * feather(131., 171., r) * feather(7., 23., g - b)
    blue_hair = feather(9., 22., g - r) * feather(17., 33., b - g) * feather(78., 108., b)
    saturated = np.maximum(feather(24., 43., r - b), feather(12., 26., g - r) * feather(7., 23., g - b))
    skin_guard = skin_matte(rgb, opacity, xx, yy, face_x, chin, scale, falling, action in FESTIVAL)
    # Tiny hands emerging from a sideways cuff lose much of their chroma
    # in the source. Restrict this second check to pale, outer sleeve ends.
    cuffs = ((np.abs(u) > 41.) & (np.abs(u) < 96.) & (v > .14) & (v < .56) &
             (r > 178.) & (g > 146.) & (r-g > 3.) & (r-b > -6.) & (r-b < 59.) & (opacity > .62))
    cuffs = cv2.medianBlur(cuffs.astype(np.uint8), 3)
    cuffs = cv2.dilate(cuffs, np.ones((3, 3), np.uint8))
    skin_guard = np.maximum(skin_guard, cv2.GaussianBlur(cuffs.astype(np.float32), (3, 3), .65))
    # A lit cheek can be connected to a cool shoulder strap by a few
    # warm dots. Above the chest, require nearby skin rather than a strap's
    # pink ink alone before restoring a hand over the new collar.
    neck = feather(1., 5., (yy - chin) / scale) * feather(.32, .23, v) * feather(36., 28., np.abs(u))
    human = ((r-g >= 14.) & (r-b >= 19.) & (g-b >= 2.) & (r > 177.) & (g > 144.)).astype(np.uint8)
    human = cv2.dilate(cv2.medianBlur(human, 3), np.ones((5, 5), np.uint8))
    skin_guard *= 1. - neck * (1. - human.astype(np.float32)) * (1. - falling)
    if pose.device is not None and action not in FESTIVAL:
        props = pose.device
    elif action == "堆雪人":
        props = snowball_guard(rgb, opacity, yy, chin, scale)
    elif action == "涮火锅":
        props = hotpot_guard(rgb, opacity, u, v, scale)
    elif action == "写代码":
        props = screen_guard(rgb, opacity, u, v, scale)
    else:
        props = foreground_matte(action, rgb, opacity, u, v, xx, yy, face_x, chin, scale)
        if pose.device is not None:
            props = np.maximum(props, pose.device)

    # Use the cloth in the original pose as the stencil, including skirt, cuffs,
    # and shoes. On a fall, also accept fabric alongside the displaced face.
    below_face = feather(-5. * scale, 5. * scale, yy - chin)
    distance_to_face = np.abs(xx - face_x) / scale
    across_face = feather(40., 64., distance_to_face) * feather(chin - 56.*scale, chin - 29.*scale, yy)
    shape_midpoint = (xx[opacity > .55].min() + xx[opacity > .55].max()) * .5 if np.any(opacity > .55) else face_x
    side = np.sign(shape_midpoint - face_x) if falling > .3 else np.sign(facing)
    away_from_face = feather(22., 39., side * (xx - face_x) / scale)
    sweep = np.maximum(below_face, across_face * away_from_face * max(.24 * abs(facing), falling))
    torso = feather(-.17, .12, v) * feather(1.32, 1.035, v) * feather(120., 83., np.abs(u))
    horizontal = falling * away_from_face * feather(chin - 39.*scale, chin + 9.*scale, yy)
    body = np.maximum(sweep * torso, horizontal)
    original_lace = feather(91., 143., luma) * neutral
    dark_fabric = feather(167., 110., b) * feather(22., 5., g - r) * feather(2., 15., b - g)
    fabric = np.maximum(original_lace, dark_fabric)

    # A glance is independent of the torso. Only a genuine profile, a back
    # view or a folded body calls for hiding the chest motif and pockets.
    centered = pose.front * (1.-feather(.14, .74, seated)) * (1.-feather(.12, .56, falling))
    resting = action in ("睡觉-循环", "原地小憩沉眠")
    if resting:
        centered = 0.
        knees = ((r > 154.) & (g > 123.) & (r - g > 11.) & (r - b > 9.) &
                 (yy > chin + 5.*scale) & (np.abs(xx - face_x) < 60.*scale))
        skin_guard = np.maximum(skin_guard, coherent_region(knees, 70.*scale**2, 7))
    bib = ((original_lace > .65) & (np.abs(u) < 53.) & (v > .20) & (v < .76) &
           (opacity > .74) & (saturated < .32) & (skin_guard < .5))
    bib_region = coherent_region(bib, 380. * scale**2, 15)
    bib = bib_region * (1. - props)
    # Preserve skin, bright blue locks, fins, and brightly colored accessories;
    # the old apron badge is inside the detected opaque cloth, so it can change.
    uncovered = np.maximum.reduce([skin, blue_hair, saturated])
    protection = np.maximum(uncovered, props)
    protection *= 1. - .98 * bib * (1. - skin_guard)
    fabric = np.maximum(fabric, bib)
    strength = body * fabric * (1. - protection) * visible
    # Resolve material ownership in connected regions before applying the print.
    # Chroma is shared by four pixels in the source video; using it as an opacity
    # value on individual pixels would perforate fine seams and the whale badge.
    strength = solid_fabric(strength)
    panel = feather(42., 29., np.abs(u)) * feather(-.02, .08, v) * feather(.88, .71, v)
    # Preserve blue locks crossing the shoulders; the printed whale and
    # gold stitches below the belt live inside the dress itself.
    shoulder = np.maximum(feather(.31, .16, v), feather(27., 43., np.abs(u)))
    panel *= (1. - saturated) * (1. - blue_hair * (1. - bib) * shoulder) * visible
    panel = np.maximum(panel, bib * visible)
    strength = np.maximum(strength, solid_fabric(panel) * centered)
    # The original lace has small gold ornaments. Treat isolated gold stitches
    # as part of the cloth, but leave large colored props in front.
    decoration = feather(.51, .62, v) * feather(.86, .74, v) * feather(59., 46., np.abs(u))
    fill = cv2.morphologyEx(strength, cv2.MORPH_CLOSE, np.ones((11, 11), np.uint8))
    strength = np.maximum(strength, fill * decoration * centered)

    # Warm highlights on the original cream ruffle are cloth, not fingers.
    # Replace them as a continuous seam. Leave the upper edges of the shoes
    # and the lit silhouette antialiased rather than copying bright lace.
    cloth_light = feather(53., 29., np.abs(r-b)) * feather(44., 21., np.abs(r-g))
    bright = feather(83., 138., luma) * cloth_light
    hem_area = feather(.63, .73, v) * feather(.982, .90, v) * feather(92., 68., np.abs(u))
    collar_area = feather(-.04, .015, v) * feather(.28, .17, v) * feather(37., 28., np.abs(u))
    seams = np.maximum(hem_area, collar_area * centered)
    seam = cv2.morphologyEx(bright, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    seam = feather(.13, .62, seam) * seams * visible * (1. - blue_hair)
    strength = np.maximum(strength, seam * (1. - falling))
    # When the back faces us, the blue tail crosses the lower dress. Its
    # shadow has lower saturation than the hair tips and used to get dyed.
    if action in ("小幅度原地360度旋转展示", "用鲸鱼尾巴拍打地面", "原地左转奔跑", "开心小跑"):
        deep_blue = feather(33., 49., b-r) * feather(22., 35., b-g) * feather(62., 91., b)
        tail = cv2.morphologyEx(deep_blue, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
        tail = cv2.dilate(tail, np.ones((5, 5), np.uint8))
        tail *= feather(.30, .47, v) * (1. - centered) * feather(.96, .87, v)
        props = np.maximum(props, cv2.GaussianBlur(tail, (3, 3), .62))

    # The headdress follows the existing lace. The crescent can also rest
    # on confirmed hair pixels, while keeping every underlying edge intact.
    hx = 134. + (xx - pose.scalp_x) / (scale * .91 * (1. - .10 * abs(facing)))
    hy = 79. + (yy - pose.scalp_y) / (.89 * scale)
    above_face = feather(chin - 38. * scale, chin - 58. * scale, yy)
    band_shape = feather(5., 24., hy) * feather(145., 120., hy) * feather(111., 86., np.abs(hx - 134.))
    band_color = feather(-7., 4., r-g) * feather(23., 11., b-r)
    band = band_shape * above_face * original_lace * band_color * (1. - skin) * (1.-saturated) * visible
    band = solid_fabric(band)
    band = cv2.morphologyEx(band, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    # The original lace should not show as a white dotted line between
    # the dark bow and the outer contour of the band.
    band = np.minimum(band * 1.36, 1.)
    ribbon_anchors = cv2.dilate(band, np.ones((29, 29), np.uint8))
    # The side bow turns with the headband. A full bow avoids a sequence of
    # cropped half-bows at the temple when the character glances sideways.
    bow_x = hx - 23. * facing
    bow_support = cv2.dilate(band, np.ones((47, 47), np.uint8))
    # A cool printed badge may lie between the fingers of clasped hands.
    inside = feather(26., 17., np.abs(u)) * feather(.23, .35, v) * feather(.69, .53, v)
    badge = feather(6., 24., b-r) * inside * centered
    foreground = np.maximum(skin_guard * (1.-badge), props)
    sleeve = None
    if action in FESTIVAL and pose.device is not None and np.any(pose.device):
        # A crossed arm belongs above the print, but its cloth still needs
        # the selected color. Retain the paper, fingers and cuff outlines.
        navy = (feather(6., 17., b-g) * feather(106., 76., b) *
                feather(14., 30., r) * feather(13., 3., g-r))
        sleeve = solid_fabric(navy) * pose.device * (1.-skin_guard) * feather(.58, .42, v)
    crown_weight = (above_face * visible *
                    (1. - np.maximum(skin, saturated)) * pose.front)
    outputs = []
    for style in styles:
        rig = rigs[style]
        target = garment_palette(style, luma, original_lace, u, v, centered)
        pajamas = style == "moon"
        if centered > .005:
            middle, top, waist, bottom, bend, width = PATTERN[style]
            ax = middle + u / (width * (1. - .06 * abs(facing)))
            # Map the hem separately. The illustrated model has longer legs
            # than the animated pet, so a single stretch would repeat the hem
            # over its knees and turn the lower lace into a second skirt.
            hem = 351. if pajamas else 335.
            ay = np.interp(v, [0., bend, .84, 1.], [top, waist, hem, bottom]).astype(np.float32)
            details, depth = cloth_texture(rig.garment, ax, ay, style)
            depth *= centered * feather(.90, .82, v)
            target += (details - target) * depth[..., None]
        coverage = strength
        if style == "midnight":
            # Keep the dark tights and the pleat ends opaque. Low coverage
            # would bring back small pink blocks where the legs meet lace.
            tights = feather(.775, .86, v) * feather(1.07, .995, v) * feather(45., 31., np.abs(u))
            coverage = np.maximum(coverage, centered * tights * visible * (1. - blue_hair))
        painted = rgb + (target - rgb) * coverage[..., None]
        ribbon = accessory_palette(style, luma)
        painted += (ribbon - painted) * band[..., None]

        crown_x = bow_x if style == "cafe" else hx
        detail, depth = cloth_texture(rig.crown, crown_x, hy, style)
        if style == "midnight":
            support = ribbon_anchors * feather(94., 76., hy) * feather(77., 51., np.abs(hx - 134.))
        elif style == "cafe":
            # Keep the original ruffled arch and place only the brown bow on it.
            # Drawing the template arch as well creates a second moving outline.
            red, green, blue = detail.transpose(2, 0, 1)
            bow = (red-blue > 17.) & (red-green > 13.) & (green < 180.) & (bow_x > 172.)
            support = bow_support * coherent_region(bow, 16.*scale**2, 3)
        else:
            support = feather(38., 46., hx - 134.) * feather(54., 70., b-r)
        painted += (detail - painted) * (depth * crown_weight * support * .98)[..., None]

        painted += (rgb - painted) * foreground[..., None]
        if sleeve is not None:
            lining = garment_palette(style, luma, original_lace, np.full_like(u, 40.), v, 1.)
            painted += (lining - painted) * sleeve[..., None]
        result = region.copy()
        result[..., :3] = clean_lines(painted, opacity)
        if pajamas:
            hair = feather(6., 20., b-r) * feather(.0, 7., g-r) * feather(7., 20., b-g)
            # Avoid leaving the blue/gold embroidery of the old skirt floating
            # beside the trouser seam. Connected locks and large props take priority.
            trim = feather(.50, .68, v) * feather(.91, .78, v) * feather(78., 54., np.abs(u))
            trim *= centered
            colored = np.maximum(hair, saturated)
            large = cv2.morphologyEx(colored, cv2.MORPH_OPEN, np.ones((7, 7), np.uint8))
            protected = np.maximum.reduce([foreground, large, colored * (1.-trim)])
            adjusted = opacity if resting else pajama_outline(opacity, u, v, protected, scale, seated, falling)
            result[..., 3] = np.rint(255. * adjusted).astype(np.uint8)
        # Preserve occluder colors without reviving any discarded hem alpha.
        keep_color = foreground >= .98
        if sleeve is not None:
            keep_color &= sleeve < .01
        result[..., :3][keep_color] = region[..., :3][keep_color]
        outputs.append(result)
    return outputs
