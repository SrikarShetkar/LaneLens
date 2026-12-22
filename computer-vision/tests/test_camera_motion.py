import sys
import unittest
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import app


def textured_frame(seed=7):
    rng = np.random.default_rng(seed)
    frame = rng.integers(30, 220, (360, 640, 3), dtype=np.uint8)
    for x in range(40, 640, 80):
        cv2.rectangle(frame, (x, 20), (x + 45, 330), (225, 225, 225), -1)
    for y in range(45, 360, 75):
        cv2.line(frame, (0, y), (640, y), (40, 40, 40), 3)
    return frame


def shifted(frame, x, y=0):
    matrix = np.float32([[1, 0, x], [0, 1, y]])
    return cv2.warpAffine(frame, matrix, (frame.shape[1], frame.shape[0]))


def add_moving_object(frame, box, seed):
    output = frame.copy()
    x1, y1, x2, y2 = box
    rng = np.random.default_rng(seed)
    output[y1:y2, x1:x2] = rng.integers(20, 235, (y2 - y1, x2 - x1, 3), dtype=np.uint8)
    return output


class CameraMotionTests(unittest.TestCase):
    def setUp(self):
        app.camera_motion_states.clear()

    def test_stationary_camera_is_stable(self):
        frame = textured_frame()
        first = app.detect_camera_movement("stationary", frame)
        second = app.detect_camera_movement("stationary", frame)
        self.assertEqual(first["status"], "INSUFFICIENT DATA")
        self.assertEqual(second["status"], "STABLE")
        self.assertFalse(second["detected"])

    def test_vehicle_movement_does_not_trigger_camera_movement(self):
        base = textured_frame(11)
        first = add_moving_object(base, (80, 180, 170, 270), 1)
        second = add_moving_object(base, (180, 180, 270, 270), 2)
        app.detect_camera_movement("vehicle", first, [(80, 180, 170, 270)])
        result = app.detect_camera_movement("vehicle", second, [(180, 180, 270, 270)])
        self.assertEqual(result["status"], "STABLE")
        self.assertFalse(result["detected"])

    def test_pedestrian_movement_does_not_trigger_camera_movement(self):
        base = textured_frame(13)
        first = add_moving_object(base, (300, 145, 335, 245), 3)
        second = add_moving_object(base, (390, 145, 425, 245), 4)
        app.detect_camera_movement("pedestrian", first, [(300, 145, 335, 245)])
        result = app.detect_camera_movement("pedestrian", second, [(390, 145, 425, 245)])
        self.assertEqual(result["status"], "STABLE")
        self.assertFalse(result["detected"])

    def test_lighting_change_is_not_camera_movement(self):
        base = textured_frame(17)
        brighter = cv2.convertScaleAbs(base, alpha=1.0, beta=45)
        app.detect_camera_movement("lighting", base)
        result = app.detect_camera_movement("lighting", brighter)
        self.assertEqual(result["status"], "STABLE")
        self.assertFalse(result["detected"])

    def test_moving_shadow_is_not_camera_movement(self):
        base = textured_frame(19)
        shadowed = base.copy()
        cv2.rectangle(shadowed, (100, 80), (330, 285), (35, 35, 35), -1)
        moved_shadow = base.copy()
        cv2.rectangle(moved_shadow, (250, 80), (480, 285), (35, 35, 35), -1)
        app.detect_camera_movement("shadow", shadowed)
        result = app.detect_camera_movement("shadow", moved_shadow)
        self.assertEqual(result["status"], "STABLE")
        self.assertFalse(result["detected"])

    def test_small_vibration_is_below_movement_threshold(self):
        base = textured_frame(23)
        app.detect_camera_movement("vibration", base)
        result = app.detect_camera_movement("vibration", shifted(base, 1.5))
        self.assertEqual(result["status"], "STABLE")
        self.assertFalse(result["detected"])

    def test_deliberate_shift_requires_two_consecutive_candidates(self):
        base = textured_frame(29)
        app.detect_camera_movement("shift", base)
        first = app.detect_camera_movement("shift", shifted(base, 5))
        second = app.detect_camera_movement("shift", shifted(base, 10))
        self.assertEqual(first["status"], "MOTION UNCONFIRMED")
        self.assertEqual(second["status"], "MOVEMENT DETECTED")
        self.assertTrue(second["detected"])

    def test_moved_and_returned_camera_remains_movement_detected(self):
        base = textured_frame(31)
        app.detect_camera_movement("returned", base)
        app.detect_camera_movement("returned", shifted(base, 5))
        app.detect_camera_movement("returned", shifted(base, 10))
        result = app.detect_camera_movement("returned", base)
        self.assertEqual(result["status"], "MOVEMENT DETECTED")
        self.assertTrue(result["detected"])


if __name__ == "__main__":
    unittest.main()
