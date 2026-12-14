"""Regression checks for wardrobe continuity, moving detail and foreground objects."""
from pathlib import Path
import sys
import unittest

import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from wardrobe_temporal import Frame, OutfitSequence, advance, finish_hem
from wardrobe_fit import cloth_texture, skin_matte, solid_fabric
from wardrobe_laptop import device_matte, device_track, TRACKS
from unittest.mock import Mock


def image(color=(175, 145, 192), alpha=255):
    frame = np.empty((24, 32, 4), dtype=np.uint8)
    frame[..., :3] = color
    frame[..., 3] = alpha
    return frame


class GarmentContinuity(unittest.TestCase):
    def test_bib_and_skirt_cannot_flash_on_an_unchanged_pose_or_loop_edge(self):
        native = image((218, 217, 223))
        pajamas = image()
        pajamas[12:19, 1:9, 3] = 0
        seq = OutfitSequence()
        for index in range(29):
            seq.append(native, native if index in (0, 14) else pajamas)
        seq.stabilize()
        for index in range(29):
            fixed = seq.compose(index, native)
            self.assertLess(abs(int(fixed[10, 15, 1])-145), 14)
            self.assertLess(int(fixed[15, 4, 3]), 14)

    def test_opaque_prop_appears_immediately_and_source_transparency_is_preserved(self):
        native, pajamas = image((225, 221, 218)), image()
        held = native.copy()
        held[6:17, 4:21] = (24, 90, 110, 255)
        held[21:] = (0, 0, 0, 0)
        clothed_with_prop = pajamas.copy()
        clothed_with_prop[6:17, 4:21] = held[6:17, 4:21]
        clothed_with_prop[21:] = 0
        seq = OutfitSequence()
        for index in range(17):
            seq.append(native if index < 9 else held, pajamas if index < 9 else clothed_with_prop)
        seq.stabilize()
        output = seq.compose(9, held)
        np.testing.assert_array_equal(output[6:17, 4:21], held[6:17, 4:21])
        self.assertFalse(output[21:, :, 3].any())

    def test_bow_and_bodice_do_not_drag_each_other_during_a_turn(self):
        native = np.full((100, 36, 4), 185, np.uint8)
        start = np.zeros_like(native, dtype=np.int16)
        end = np.full_like(start, 145)
        old = Frame(0, 0, native, start, anchors=(10., 90., 120., 12., 4.))

        def filtered(anchors):
            following = Frame(0, 0, native, end, anchors=anchors)
            return advance(following, old, start)

        turn = filtered((14., 90., 120., 12., 4.))
        self.assertLess(turn[:50].max(), 10)
        self.assertEqual(turn[50:].min(), 145)
        tilt = filtered((10., 90., 120., 16., 4.))
        self.assertEqual(tilt[:50].min(), 145)
        self.assertLess(tilt[50:].max(), 10)
        # A one-row change at the shoe edge must not release the print.
        self.assertLess(filtered((10., 90., 121., 12., 4.)).max(), 10)

    def test_cut_cannot_leave_translucent_speckles_outside_the_pants(self):
        native = np.full((64, 72), 255, np.uint8)
        cut = native.copy()
        cut[:, :26] = 0
        cut[14:17, 8:11] = 48
        cut[29:33, 15:19] = 161
        actual = finish_hem(native, cut)
        self.assertFalse(actual[:, :24].any())
        self.assertTrue(np.all(actual[:, 29:] == 255))

    def test_whale_inside_cafe_apron_is_not_keyed_out_as_blue_hair(self):
        atlas = np.full((350, 240, 4), [0.23, 0.38, 0.70, 1.], np.float32)
        _, alpha = cloth_texture(atlas, np.float32([[136., 55.]]), np.float32([[286., 90.]]), "cafe")
        self.assertGreater(alpha[0, 0], .99)
        self.assertLess(alpha[0, 1], .01)

    def test_shaded_fingertip_is_protected_but_similar_lace_is_not(self):
        rgb = np.full((80, 82, 3), (30., 35., 59.), dtype=np.float32)
        rgb[20:34, 15:32] = (232., 216., 217.)
        rgb[22:31, 20:29] = (238., 217., 211.)
        rgb[20:34, 48:65] = (229., 219., 223.)
        y, x = np.indices(rgb.shape[:2], dtype=np.float32)
        skin = skin_matte(rgb, np.ones_like(x), x, y, 41., 2., 1., 0.)
        self.assertGreater(skin[28, 16], .98)
        self.assertLess(skin[28, 55], .02)

    def test_two_pixel_chroma_gap_is_closed_without_blurring_the_silhouette(self):
        cloth = np.zeros((45, 45), np.float32)
        cloth[6:39, 6:39] = 1.
        cloth[20:22, 18:20] = 0.
        fitted = solid_fabric(cloth)
        self.assertGreater(fitted[21, 19], .98)
        self.assertLess(fitted[:, :4].max(), .01)

    def test_lantern_light_does_not_turn_apron_into_a_hand(self):
        rgb = np.full((80, 108, 3), (27., 31., 55.), dtype=np.float32)
        rgb[26:53, 30:80] = (240., 219., 213.)
        rgb[28:42, 87:100] = (247., 215., 206.)
        y, x = np.indices(rgb.shape[:2], dtype=np.float32)
        mask = skin_matte(rgb, np.ones_like(x), x, y, 52., 0., 1., 0., warm_lace=True)
        self.assertLess(mask[39, 55], .02)
        self.assertGreater(mask[36, 92], .98)

    def test_foreground_keyframes_ignore_an_unrelated_video_with_the_same_name(self):
        for name in TRACKS:
            changed = Mock(stem=name)
            changed.read_bytes.return_value = b"different source"
            self.assertIsNone(device_track(changed))

    def test_laptop_lid_brackets_and_controller_landing_match_the_master(self):
        source = Path(__file__).resolve().parents[2] / "assets" / "webm"
        if not source.is_dir():
            self.skipTest("Original animations not available")
        for name, cases in (
            ("写代码", [(13, 263, 275, False), (26, 292, 239, True),
                     (218, 304, 245, True), (230, 302, 272, False)]),
            ("玩游戏气急败坏", [(72, 286, 244, True), (96, 286, 244, False),
                          (96, 209, 324, True)]),
        ):
            track = device_track(source / (name+".webm"))
            self.assertIsNotNone(track)
            for frame, x, y, covered in cases:
                with self.subTest(name=name, frame=frame, position=(x, y)):
                    matte = device_matte(track, frame, (160, 180, 220, 175))
                    self.assertEqual(matte[y-180, x-160] > .90, covered)

    def test_empty_patch_is_a_valid_frame(self):
        native = image(alpha=0)
        seq = OutfitSequence()
        seq.append(native, native)
        seq.stabilize()
        np.testing.assert_array_equal(seq.compose(0, native), native)


if __name__ == '__main__':
    unittest.main()
