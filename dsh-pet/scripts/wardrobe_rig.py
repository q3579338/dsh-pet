"""Track the pose and load the wardrobe material for each original animation."""

from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from wardrobe_laptop import Laptop, device_matte, device_track
from wardrobe_fit import FESTIVAL, FramePose, feather as ramp, paint_outfits


ART = Path(__file__).resolve().parents[1] / "assets" / "wardrobe"
POSE_WIDTH, POSE_HEIGHT = 270, 400
STYLES = ("midnight", "cafe", "moon")

# In these clips a foreground object, effect or abrupt pose cut briefly
# replaces the tracked neckline or feet. Bind stabilization to local source
# motion only, so a moving prop cannot release a whole layer of the dress.
LOCAL_MOTION = frozenset({
    "变鸽子", "插茱萸赏菊", "拆礼物", "晨间刷牙", "穿针乞巧", "吹笛子", "吹气球",
    "吃饺子", "吃晚餐", "吃长寿面", "吃Token", "大口吃零食", "涮火锅", "中秋赏月吃月饼",
    "动物环绕", "放烟花", "工作状态-垂头叹气冒汗", "蝴蝶蜜蜂环绕头顶开花",
    "萌化小幽灵", "螃蟹走路", "凭空生花", "三球抛接", "踢毽子", "玩游戏气急败坏",
    "小提琴演奏", "摇扇纳凉", "原地跳跃抓碎头顶物品", "整体换装试色", "装点圣诞树",
    "余额-袋空如洗", "余额-分文不剩", "余额-金袋叮当", "余额-钱袋满溢", "余额-钱袋如常",
})

# Broad skin-toned objects can briefly join the face in these six source clips.
HEAD_TRACK = frozenset({"拆礼物", "晨间刷牙", "变鸽子", "吃长寿面", "动物环绕", "放烟花"})

# Coordinates of the actual garments in the approved artwork. The masks isolate
# clothing, shoes and hair accessories from the template's hair, face and hands.
GARMENTS = {
    "midnight": [
        (113, 198), (150, 198), (164, 213), (168, 235), (174, 253),
        (177, 266), (190, 281), (207, 302), (201, 319), (170, 333),
        (160, 333), (168, 359), (166, 375), (146, 385), (129, 375),
        (130, 338), (122, 338), (122, 373), (101, 384), (92, 369),
        (94, 333), (67, 328), (58, 315), (55, 299), (68, 285),
        (81, 269), (93, 241), (96, 219),
    ],
    "cafe": [
        (115, 198), (153, 198), (165, 213), (170, 235), (181, 263),
        (207, 289), (213, 309), (195, 324), (168, 330), (171, 347),
        (179, 368), (163, 380), (138, 374), (134, 332), (127, 333),
        (126, 366), (116, 378), (94, 374), (88, 360), (94, 329),
        (74, 322), (59, 308), (61, 294), (84, 273), (95, 247),
        (94, 226), (103, 213),
    ],
    "moon": [
        (112, 193), (151, 193), (167, 211), (170, 232), (176, 248),
        (184, 267), (174, 283), (173, 298), (178, 322), (177, 347),
        (169, 354), (181, 363), (177, 379), (156, 385), (133, 382),
        (128, 373), (123, 381), (100, 384), (79, 376), (77, 363),
        (91, 351), (86, 340), (90, 316), (86, 296), (80, 281),
        (77, 265), (87, 245), (88, 228), (99, 211),
    ],
}
CROWNS = {
    "midnight": [(48, 106), (62, 83), (83, 69), (85, 54), (92, 48), (114, 48),
                 (132, 54), (147, 49), (168, 49), (179, 53), (184, 65), (178, 74),
                 (194, 88), (204, 108), (196, 111), (184, 88), (162, 79),
                 (135, 70), (109, 77), (84, 88), (62, 107)],
    "cafe": [(40, 156), (36, 139), (43, 112), (56, 87), (73, 66), (95, 52),
             (126, 43), (146, 40), (164, 45), (182, 59), (197, 76), (205, 98),
             (219, 119), (212, 134), (201, 138), (190, 132), (174, 120), (171, 104),
             (172, 91), (157, 75), (131, 65), (108, 69), (86, 79), (65, 97),
             (54, 117), (48, 146)],
    "moon": [(179, 106), (190, 104), (200, 109), (205, 118),
             (201, 129), (187, 134), (174, 127), (171, 116)],
}


def premultiply(image):
    data = image.astype(np.float32) / 255.
    data[..., :3] *= data[..., 3:4]
    return data


def layer_mask(vertices):
    mask = np.zeros((POSE_HEIGHT * 2, POSE_WIDTH * 2), np.uint8)
    cv2.fillPoly(mask, [np.array(vertices, dtype=np.int32) * 2], 255, lineType=cv2.LINE_AA)
    return cv2.resize(mask, (POSE_WIDTH, POSE_HEIGHT), interpolation=cv2.INTER_AREA).astype(np.float32) / 255.


@dataclass
class OutfitRig:
    crown: np.ndarray
    garment: np.ndarray


def load_rig(style):
    raw = cv2.imdecode(np.fromfile(ART / (style + ".png"), np.uint8), cv2.IMREAD_UNCHANGED)
    image = cv2.cvtColor(raw, cv2.COLOR_BGRA2RGBA)
    width = round(image.shape[1] * 365 / image.shape[0])
    atlas = np.zeros((POSE_HEIGHT, POSE_WIDTH, 4), np.float32)
    left = (POSE_WIDTH - width) // 2
    atlas[16:381, left:left + width] = cv2.resize(premultiply(image), (width, 365), interpolation=cv2.INTER_AREA)
    # The torso covers roughly 100 output rows for 175 rows of cloth.
    # Band-limit fine piping and button lines before inverse mapping them.
    garment = atlas * layer_mask(GARMENTS[style])[..., None]
    garment = cv2.GaussianBlur(garment, (3, 5), .36, sigmaY=.65)
    return OutfitRig(atlas * layer_mask(CROWNS[style])[..., None], garment)


RIGS = {style: load_rig(style) for style in STYLES}


def components(binary):
    count, labels, stats, centers = cv2.connectedComponentsWithStats(binary.astype(np.uint8))
    return labels, [(i, stats[i], tuple(centers[i])) for i in range(1, count)]


def ease(previous, next_value, speed):
    return previous * (1. - speed) + next_value * speed


class OutfitFrames:
    """Track each clip independently and fit clothes within the source pose."""

    def __init__(self, width, height, name, source_path=None):
        self.width, self.height, self.name = width, height, name
        self.frame_index = -1
        self.device = device_track(source_path)
        self.laptop = None
        if self.device is None and name == "写代码" and source_path:
            self.laptop = Laptop(source_path, width, height)
        self.previous = None
        self.facing = 0.
        self.last_head = None
        self.scalp_top = None
        self.scalp_center = None
        self.torso_x = self.torso_y = self.torso_scale = None
        self.soles = None
        self.anchors = None
        self.is_sleep = any(part in name for part in ("睡觉", "小憩", "沉眠"))

    def locate(self, rgb, alpha, x, y, width, height):
        r, g, b = rgb.transpose(2, 0, 1)
        skin = ((alpha > .68) & (r >= 175) & (g >= 151) & (r - g > 9) & (r - g < 42) &
                (r - b > 12) & (r - b < 64) & (g - b < 34))
        blue = (alpha > .59) & (b - r > 43.) & (b - g > 27.) & (g > 33.)
        yy, xx = np.where(blue)
        if xx.size < 360:
            return self.previous, skin, blue
        top, bottom = np.quantile(yy, [.026, .94]) + y
        hair_height = max(45., bottom - top)
        if self.scalp_top is not None and abs(top - self.scalp_top) < 16:
            speed = float(ramp(1.2, 6., abs(top - self.scalp_top)))
            self.scalp_top = ease(self.scalp_top, float(top), .34 + .66*speed)
        else:
            self.scalp_top = float(top)
        skull = xx[(yy + y) < top + hair_height * .37]
        center = float(np.median(skull)) + x if skull.size else self.width / 2.
        if self.scalp_center is not None and abs(center - self.scalp_center) < 18:
            speed = float(ramp(1.2, 6., abs(center - self.scalp_center)))
            self.scalp_center = ease(self.scalp_center, center, .34 + .66*speed)
        else:
            self.scalp_center = center
        prev = self.previous
        lean_ratio = width / height
        head_ratio = .655
        if self.name == "原地跳跃抓碎头顶物品":
            head_ratio = .54 if float(top) < 90. else .655
        if lean_ratio > .87:
            head_ratio += min(.15, (lean_ratio - .87) * .50)
        default_x, default_y, default_size = center, top + hair_height * head_ratio, float(np.clip(hair_height / 189., .60, 1.25))
        local_y = (np.arange(rgb.shape[0], dtype=np.float32) + y)[:, None]
        face_band = (local_y > default_y - 74. * default_size) & (local_y <= default_y + 15. * default_size)
        candidates = cv2.morphologyEx((skin & face_band).astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
        _, spots = components(candidates)
        primary = None
        high = -1.
        for _, (left, top, w, h, area), (cx, _) in spots:
            px, py = cx + x, top + h + y
            if w < 12 or h < 11 or area < 125 or abs(px - default_x) > max(58., hair_height * .42):
                continue
            if py > default_y + 18. * default_size or py < top + .29 * hair_height:
                continue
            expect = prev if prev is not None else (default_x, default_y, default_size)
            score = area / (1. + abs(px - expect[0]) / 36 + abs(py - expect[1]) / 32 + abs(py - default_y) / 64)
            if score > high:
                capped_chin = min(py, default_y + 7. * default_size)
                face_scale = default_size if w < 38 else ease(default_size, w / 76, .42)
                primary = (float(px), float(capped_chin), float(np.clip(face_scale, .60, 1.26)))
                high = score
        if primary is None:
            primary = (center, default_y, default_size)
        if prev is not None and abs(prev[0] - primary[0]) < 38 and abs(prev[1] - primary[1]) < 43:
            primary = tuple(ease(a, b, .56) for a, b in zip(prev, primary))
        if self.name in HEAD_TRACK and prev and self.last_head is not None:
            # Warm props can connect to the chin. They must not add an inch to
            # the head while the hairline is still. Keep genuine travel intact.
            head_dy = self.scalp_top - self.last_head
            drift = primary[1] - prev[1] - head_dy
            if abs(head_dy) < 5. and abs(drift) < 28.:
                chin_y = prev[1] + head_dy + np.clip(drift * .28, -.72, .72)
                primary = (primary[0], float(chin_y), primary[2])
        self.last_head = self.scalp_top
        self.previous = primary
        return primary, skin, blue

    def render(self, source, styles):
        self.frame_index += 1
        area = cv2.findNonZero(cv2.compare(source[..., 3], 20, cv2.CMP_GT))
        if area is None:
            return [source for _ in styles]
        sx, sy, sw, sh = cv2.boundingRect(area)
        pad = 18
        x, y = max(0, sx - pad), max(0, sy - pad)
        right, bottom = min(self.width, sx + sw + pad), min(self.height, sy + sh + pad)
        region = source[y:bottom, x:right]
        alpha = region[..., 3].astype(np.float32) / 255.
        rgb = region[..., :3].astype(np.float32)
        pose, skin_data, hair_data = self.locate(rgb, alpha, x, y, sw, sh)
        if pose is None:
            return [source for _ in styles]
        face_x, chin, scale = map(float, pose)
        xx, yy = np.meshgrid(np.arange(x, right, dtype=np.float32), np.arange(y, bottom, dtype=np.float32))
        r, g, b = rgb.transpose(2, 0, 1)

        # Character width and facing derive from connected opaque blue hair beside
        # the face. The face moves relative to the torso in side view.
        around_head = (yy >= chin - 90. * scale) & (yy < chin + 2. * scale) & (abs(xx - face_x) < 120. * scale)
        head_columns = xx[hair_data & around_head]
        # The two locks of hair form separate clusters. Their median can jump
        # across the entire face when one lock gains just a few blue pixels.
        middle = float(np.mean(head_columns)) if head_columns.size else face_x
        scalp = self.scalp_center if self.scalp_center is not None else middle
        head_x = .60 * scalp + .40 * middle
        lean = float(np.clip((head_x - face_x) / (57. * scale), -.94, .94))
        self.facing = ease(self.facing, lean, .68)
        cheeks = skin_data & around_head & (np.abs(xx - face_x) < 59.*scale)
        front = float(ramp(170., 930., np.count_nonzero(cheeks) / scale**2))
        front *= float(ramp(.94, .48, abs(lean)))

        # Locate the body from the wide lace hem, even when the head turns.
        # The face and skirt have different axes. A raised hand on one side
        # must not pull a pocket sideways across the whole jacket.
        profile = float(ramp(.30, .75, abs(self.facing)))
        center = head_x + .12 * (face_x - head_x)
        foot_candidates = yy[(abs(xx - center) < (52. + 23. * profile) * scale) &
                             (yy > chin + 12. * scale) & (alpha > .57)]
        feet = float(np.quantile(foot_candidates, .993)) if foot_candidates.size > 24 else chin + 49. * scale
        # Quantiles of the sole can move one row when a tiny alpha edge
        # changes, although the torso has not moved. Keep real jump speed.
        if self.soles is not None:
            weight = float(ramp(1.25, 3.5, abs(feet - self.soles)))
            feet = ease(self.soles, feet, .24 + .76 * weight)
        if self.name in FESTIVAL:
            # The lion and scroll hide the face. In these standing clips both
            # shoes stay planted even when raised arms change the hair bounds.
            shoes = ((alpha > .86) & (yy > self.height*.78) & (abs(xx-self.width*.5) < 59.) &
                     (r < 100.) & (g < 94.) & (b < 127.))
            if np.count_nonzero(shoes) > 46:
                feet = float(np.quantile(yy[shoes], .98))
            boots = shoes & (yy > feet-15.)
            if np.count_nonzero(boots) > 46:
                center = float(np.mean(np.quantile(xx[boots], [.035, .965])))
                face_x = float(np.clip(face_x, center-19., center+19.))
                chin = float(np.clip(chin, feet-116., feet-102.))
                scale = float(np.clip(scale, .95, 1.02))
                front = 1.
        span = float(np.clip(feet - chin, 37. * scale, (119. + 18. * profile) * scale))
        seated = float(ramp(79., 53., span / scale))
        if self.is_sleep or any(name in self.name for name in ("蹲下", "堆雪人")):
            seated = max(seated, float(ramp(.86, 1.04, sw / sh)))
        hem = ((yy > feet - max(12., .34 * span)) & (yy < feet - 5. * scale) &
               (abs(xx - center) < 90. * scale) & (g > 143.) & (r > 152.) &
               (abs(r-g) < 22.) & (abs(b-g) < 32.) & (alpha > .75))
        columns = xx[hem]
        confidence = float(ramp(120., 545., columns.size / scale**2)) * (1. - seated)
        if confidence:
            left_hem, right_hem = np.quantile(columns, [.035, .965])
            width = right_hem - left_hem
            confidence *= float(ramp(49., 95., width / scale))
            reach = 5. if self.name in FESTIVAL else 27.
            measured = float(np.clip((left_hem + right_hem) * .5, center-reach*scale, center+reach*scale))
            center = ease(center, measured, .95 * confidence)
            scale = ease(scale, float(np.clip(width / 112., scale*.92, scale*1.13)), .65 * confidence)
        if self.name in FESTIVAL:
            # Paper passing in front of the hem should not stretch the print.
            scale = .98
            if self.torso_x is not None:
                center = float(np.clip(center, self.torso_x-2., self.torso_x+2.))
        if self.torso_x is not None:
            # Dampen subpixel jitter without delaying a run or a jump.
            speed = float(ramp(1., 9., abs(center - self.torso_x)))
            if self.name in HEAD_TRACK and abs(center - self.torso_x) < 10.:
                # Short changes in the visible width of the hem come from
                # passing hands and props. Smooth the stitch line as a unit.
                center = ease(self.torso_x, center, .14)
                speed = 0.
            else:
                center = ease(self.torso_x, center, .29 + .71*speed)
            scale = ease(self.torso_scale, scale, .22 + .78*speed)
        # A blink can change the lowest skin pixel by several rows. Follow the
        # soles during translation and let the neckline breathe more slowly.
        neckline = chin
        if self.torso_y is not None:
            step = feet - self.soles
            base = self.torso_y + step if abs(step) < 8. else self.torso_y
            speed = float(ramp(3., 12., abs(chin - base)))
            neckline = ease(base, chin, .14 + .86*speed)
            if self.name in FESTIVAL:
                neckline = ease(self.torso_y, chin, .115)
        if self.name == "拆礼物":
            # The feet stay planted while the tan lid crosses the face.
            # Bind the collar to the soles instead of the top edge of the box.
            planted = float(np.clip(feet, 324., 332.))
            chin = neckline = planted - 110.
            center = float(np.clip(center, 311., 314.))
            scale = .97
        self.torso_x, self.torso_y, self.torso_scale = center, neckline, scale
        self.soles = feet
        span = max(1., span + chin - neckline)
        orientation = 1. if face_x < sx + sw / 2. else -1.
        falling = 0.
        if any(name in self.name for name in ("奔跑", "急躁跑", "小跑", "下蹲压缩")):
            falling = float(ramp(1.06, 1.45, sw / sh) * ramp(.09, .17, abs(face_x - (sx + sw / 2.)) / sw))
        # A horizontal fall uses a neck-to-hip axis across the stage.
        rotation = -orientation * 1.43 * falling - self.facing * .13 * seated * (1. - falling)
        center += orientation * 31. * scale * falling
        original_chin = chin
        chin = ease(neckline, sy + .79 * sh, falling)
        span = ease(span, .32 * sw, falling)
        seated *= 1. - falling
        cos, sin = float(np.cos(rotation)), float(np.sin(rotation))
        dx = (xx - center) * cos + (yy - chin) * sin
        dy = -(xx - center) * sin + (yy - chin) * cos
        if self.name not in FESTIVAL:
            dx -= .08 * self.facing * np.maximum(0., dy) * (1. - falling) * (1. - confidence)
        u = dx / scale
        v = dy / span

        device = None
        if self.device is not None:
            device = device_matte(self.device, self.frame_index, (x, y, right-x, bottom-y))
        elif self.laptop:
            device = self.laptop.matte(source, (x, y, right-x, bottom-y))
        tracked = FramePose(
            x=xx, y=yy, u=u, v=v, face_x=face_x, chin=original_chin, scale=scale,
            device=device,
            facing=self.facing, seated=seated, falling=falling, front=front,
            scalp_x=self.scalp_center if self.scalp_center is not None else middle,
            scalp_y=self.scalp_top if self.scalp_top is not None else original_chin - 104. * scale,
        )
        if self.name not in LOCAL_MOTION:
            self.anchors = (center, neckline, feet, tracked.scalp_x, tracked.scalp_y)
        outputs = []
        for fitted in paint_outfits(region, tracked, RIGS, styles, self.name):
            frame = source.copy()
            frame[y:bottom, x:right] = fitted
            outputs.append(frame)
        return outputs
