"""Keep moving objects and crossing sleeves in front of the wardrobe artwork."""
from hashlib import sha256
import cv2
import numpy as np


# Vertices follow the opening lid and base in the original 640 x 360 clip.
# A closed laptop, the back of the screen and the open screen have very
# different colors. They still occlude the same layer during the transition.
LID = {
    14: [(246,271),(275,260),(355,260),(355,267),(357,268),(340,278),(325,283),(246,281)],
    17: [(244,270),(275,255),(357,255),(357,264),(354,270),(341,279),(325,284),(244,281)],
    20: [(244,270),(276,249),(357,249),(356,261),(351,271),(342,278),(325,284),(244,282)],
    22: [(245,268),(272,237),(353,239),(352,255),(349,271),(342,278),(325,284),(244,282)],
    24: [(246,261),(262,222),(345,222),(343,253),(354,265),(342,278),(325,284),(244,282)],
    27: [(244,254),(247,218),(334,219),(334,259),(355,264),(353,273),(330,284),(244,282)],
    30: [(239,250),(237,218),(328,220),(332,261),(356,264),(355,272),(330,284),(244,282)],
    43: [(239,251),(237,222),(324,224),(331,264),(358,265),(358,272),(331,285),(244,282)],
    205: [(239,251),(237,222),(324,224),(331,264),(358,265),(358,272),(331,285),(244,282)],
    211: [(240,253),(235,221),(324,222),(333,261),(358,264),(358,271),(331,286),(244,284)],
    217: [(245,256),(243,224),(331,225),(333,261),(358,264),(358,272),(331,286),(245,284)],
    218: [(248,262),(259,232),(345,232),(345,255),(355,263),(353,269),(326,286),(246,284)],
    220: [(247,269),(260,235),(345,235),(345,255),(355,263),(353,269),(326,286),(246,284)],
    221: [(248,270),(267,244),(345,244),(345,255),(351,264),(345,271),(326,286),(248,284)],
    222: [(251,270),(279,256),(344,256),(348,263),(350,270),(343,276),(328,284),(251,282)],
    223: [(254,271),(278,256),(345,256),(349,262),(349,269),(340,277),(327,284),(254,282)],
    229: [(254,271),(278,256),(345,256),(349,262),(349,269),(340,277),(327,284),(254,282)],
}

PAD = {
    0: [(249,237),(260,227),(323,227),(334,241),(333,263),(255,263)],
    74: [(249,237),(260,227),(323,227),(334,241),(333,263),(255,263)],
    76: [(249,242),(257,232),(322,232),(331,242),(330,266),(250,266)],
    77: [(213,272),(230,260),(273,272),(283,298),(273,317),(210,295)],
    78: [(176,300),(207,282),(274,315),(274,339),(240,343),(174,315)],
    80: [(169,318),(199,302),(261,307),(264,330),(233,342),(168,334)],
    82: [(168,320),(197,309),(260,315),(262,338),(225,344),(167,338)],
    210: [(168,320),(197,309),(260,315),(262,338),(225,344),(167,338)],
}

# The extended arm crosses the chest as the scroll turns. Key the outer
# corners of the moving paper together with the cuff, including the roll-up.
SCROLL = {
    174: [(249,231),(295,211),(353,243),(359,250),(367,265),(348,278),(333,304),(259,285)],
    176: [(206,239),(273,201),(306,247),(328,247),(335,259),(315,278),(247,308),(227,284)],
    179: [(200,191),(276,192),(276,238),(338,224),(334,248),(276,264),(276,292),(200,292)],
    204: [(200,191),(276,192),(276,238),(338,224),(334,248),(276,264),(276,292),(200,292)],
    207: [(210,207),(296,212),(296,241),(340,224),(333,252),(292,265),(281,304),(204,291)],
    209: [(230,216),(302,217),(302,239),(332,224),(331,252),(302,264),(289,308),(218,298)],
    211: [(243,224),(314,226),(314,241),(328,235),(329,260),(310,266),(303,310),(228,297)],
    213: [(250,233),(314,235),(315,244),(329,244),(328,265),(314,270),(303,310),(234,300)],
    215: [(260,242),(314,246),(317,250),(332,252),(334,269),(316,271),(312,302),(253,298)],
    217: [(265,257),(317,258),(319,263),(334,265),(334,279),(318,280),(314,294),(265,291)],
    219: [(275,268),(321,269),(323,274),(329,276),(329,286),(320,288),(316,290),(277,286)],
}

# Protect the sleeve that passes in front of the bodice during the release.
LANTERN = {
    99: [(295,231),(311,230),(337,214),(342,249),(304,263),(291,254)],
    109: [(283,217),(300,216),(341,212),(340,244),(289,245),(280,231)],
    118: [(279,190),(302,190),(341,207),(340,231),(283,226),(274,209)],
    127: [(293,171),(312,170),(340,204),(339,231),(293,209),(286,186)],
    140: [(294,171),(312,170),(340,204),(339,231),(293,209),(286,186)],
    145: [(292,196),(308,196),(342,208),(340,240),(300,241),(289,224)],
    149: [(301,212),(316,214),(343,210),(339,244),(303,241),(297,224)],
    155: [(295,217),(311,217),(338,208),(337,245),(297,241),(292,230)],
    160: [(280,215),(296,215),(311,224),(310,241),(285,241),(279,232)],
    206: [(280,215),(296,215),(311,224),(310,241),(285,241),(279,232)],
    210: [(282,226),(293,226),(308,236),(309,249),(288,251),(281,241)],
}


# Match motion timing only to the exact masters these keyframes were drawn for.
TRACKS = {
    "写福字": ("7841a47a6997bb7c90d81671d524c44b1afc87ca2e8fceb17d06d99003a67181", SCROLL),
    "放孔明灯": ("cc6540b4651f6603363dd326801921d6ba220ecaaf00828b42d248eb28beeb31", LANTERN),
    "写代码": ("0441287737cdbb993ce90dfa74c67ea4ea3549d8c8ea98946604668464589ed7", LID),
    "玩游戏气急败坏": ("8e406bc52cf2a20c9d288867367c4df7c45a5dc78443bc5c2fdc83835ac0b4c3", PAD),
}


def device_track(path):
    if not path or path.stem not in TRACKS:
        return None
    digest, keys = TRACKS[path.stem]
    if sha256(path.read_bytes()).hexdigest() != digest:
        return None
    samples = {}
    indices = sorted(keys)
    for left, right in zip(indices, indices[1:]):
        start, end = np.float32(keys[left]), np.float32(keys[right])
        for frame in range(left, right+1):
            samples[frame] = start + (end-start) * ((frame-left)/(right-left))
    return samples


def device_matte(track, frame, crop):
    x, y, w, h = crop
    mask = np.zeros((h, w), np.uint8)
    if frame in track:
        polygon = np.rint(track[frame] - [x, y]).astype(np.int32)
        cv2.fillPoly(mask, [polygon], 255, lineType=cv2.LINE_AA)
    return cv2.GaussianBlur(mask, (3, 3), .62).astype(np.float32) / 255.


class Laptop:
    # The reference polygon traces the lid and keyboard on frame 62 of 写代码.
    # Coordinates are normalized from the 640 x 360 master, like the wardrobe atlas.
    reference_box = (235, 222, 335, 285)
    search_box = (210, 191, 379, 311)
    outline = np.float32([(236, 222), (321, 225), (331, 266), (355, 263), (357, 269),
                          (331, 284), (244, 281), (236, 235)])

    def __init__(self, path, width, height):
        self.factors = np.float32([width / 640, height / 360])
        self.templates = []
        capture = cv2.VideoCapture(str(path), cv2.CAP_FFMPEG)
        try:
            capture.set(cv2.CAP_PROP_POS_FRAMES, 62)
            okay, frame = capture.read()
            if not okay:
                return
            x, y, right, bottom = self.box(self.reference_box)
            gray = cv2.cvtColor(frame[y:bottom, x:right], cv2.COLOR_BGR2GRAY)
            for scale in (.78, .90, 1., 1.1):
                self.templates.append((scale, cv2.resize(gray, None, fx=scale, fy=scale,
                                                        interpolation=cv2.INTER_AREA)))
        finally:
            capture.release()

    def box(self, bounds):
        return np.rint(np.array(bounds) * np.tile(self.factors, 2)).astype(int)

    def matte(self, source, crop):
        x, y, w, h = crop
        mask = np.zeros((h, w), np.uint8)
        if not self.templates:
            return mask.astype(np.float32)
        left, top, right, bottom = self.box(self.search_box)
        zone = cv2.cvtColor(source[top:bottom, left:right, :3], cv2.COLOR_RGB2GRAY)
        best = -1.
        for scale, reference in self.templates:
            result = cv2.matchTemplate(zone, reference, cv2.TM_CCOEFF_NORMED)
            _, score, _, (px, py) = cv2.minMaxLoc(result)
            if score > best:
                best = score
                selected = scale, px, py
        if best > .50:
            scale, px, py = selected
            offset = self.outline - np.float32(self.reference_box[:2])
            points = offset * self.factors * scale + [left+px-x, top+py-y]
            coverage = int(255 * np.clip((best - .50) / .11, 0., 1.))
            cv2.fillPoly(mask, [np.rint(points).astype(np.int32)], coverage, lineType=cv2.LINE_AA)
        return mask.astype(np.float32) / 255.
