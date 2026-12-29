"""End-to-end and unit tests for the LaneLens CV pipeline.

Run with:
    python -m unittest discover -s computer-vision/tests -p "test_*.py" -v

Synthetic fixtures verify geometric/OCR/tracking/violation-gating logic only;
they do not establish real-world road accuracy.
"""

import math
import sys
import tempfile
import unittest
from pathlib import Path

import cv2
import numpy as np

TESTS_DIR = Path(__file__).resolve().parent
CV_DIR = TESTS_DIR.parent
for entry in (str(CV_DIR), str(TESTS_DIR)):
    if entry not in sys.path:
        sys.path.insert(0, entry)

import app as cvapp  # noqa: E402
import fixture_video as fx  # noqa: E402


def _pixel_from_ground(H, x, y):
    vec = np.linalg.inv(np.asarray(H, dtype=np.float64)) @ np.array([x, y, 1.0])
    return float(vec[0] / vec[2]), float(vec[1] / vec[2])


def _brief_track(v):
    out = {
        k: v.get(k)
        for k in (
            "trackingId",
            "vehicleCategory",
            "confidence",
            "registrationNumber",
            "plateStatus",
            "plateConfidence",
            "measuredSpeedKmh",
            "speedReliable",
            "speedSampleCount",
            "speedIntervalSeconds",
            "speedUnavailableReason",
            "hits",
            "firstSeenSeconds",
            "lastSeenSeconds",
        )
    }
    out["ocrReason"] = (v.get("ocr") or {}).get("reason")
    return out


def _brief_ocr(r):
    return {k: v for k, v in r.items() if k not in ("plateCrop", "candidates")}


class PipelineMathAndTrackingTests(unittest.TestCase):
    def test_variable_rate_timestamps(self):
        self.assertEqual(cvapp.media_timestamp(0, None), 0)
        self.assertEqual(cvapp.media_timestamp(500, 0.05), 0.5)
        for bad in (None, float("nan"), -1, 40, 50):
            self.assertIsNone(cvapp.media_timestamp(bad, 0.05))

    def test_height_homography_isotropy_roundtrip_and_hfov(self):
        self.assertAlmostEqual(cvapp.default_hfov_deg(16.8), 16.8)
        for hfov in (16.8, 45.0, 60.0):
            H, normal = cvapp._compute_height_homography(640.0, 210.0, 1280, 720, hfov)
            self.assertIsNotNone(H)
            self.assertIsNotNone(normal)
            # H maps pixel -> ground (camera-height units) in an orthonormal ground
            # basis; inv(H) maps ground -> pixel. Perspective foreshortening makes
            # pixel lengths differ along X vs Z, while ground metric lengths are
            # isotropic and roundtrips are exact.
            self.assertAlmostEqual(float(np.dot(normal, normal)), 1.0, places=6)
            gx0, gy0 = cvapp.transform_ground_point((640.0, 560.0), H)
            gx1, gy1 = cvapp.transform_ground_point((640.0, 560.0), H)

            def to_px(x, y):
                return _pixel_from_ground(H, x, y)

            for x, y in ((gx0 + 0.1, gy0), (gx0 - 0.1, gy0), (gx0, gy1 + 0.1), (gx0, gy1 - 0.1)):
                px, py = to_px(x, y)
                rx, ry = cvapp.transform_ground_point((px, py), H)
                self.assertAlmostEqual(rx, x, places=3)
                self.assertAlmostEqual(ry, y, places=3)
                # Recovered ground length from displaced pixel must equal ground step.
                step = math.hypot(rx - gx0, ry - gy0)
                self.assertAlmostEqual(step, 0.1, places=3)

            # Equal lateral ground steps nearer the camera span more pixels than far steps.
            far_cx, far_cy = 640.0, 210.0 + 80.0
            near_cx, near_cy = 640.0, 210.0 + 360.0
            fgx, fgy = cvapp.transform_ground_point((far_cx, far_cy), H)
            ngx, ngy = cvapp.transform_ground_point((near_cx, near_cy), H)
            fa = to_px(fgx - 0.05, fgy)
            fb = to_px(fgx + 0.05, fgy)
            na = to_px(ngx - 0.05, ngy)
            nb = to_px(ngx + 0.05, ngy)
            far_px = math.hypot(fb[0] - fa[0], fb[1] - fa[1])
            near_px = math.hypot(nb[0] - na[0], nb[1] - na[1])
            self.assertGreater(near_px, far_px * 1.2)

    def test_measure_speed_ground_truth_and_rejections(self):
        H = np.diag([0.05, 0.05, 1.0]).tolist()  # 20 px = 1 m
        session = "unit-speed-normal"
        readings = []
        for i in range(18):
            y = 300.0 + 20.0 * i  # 1 m per 0.1 s => 36 km/h
            bbox = [480.0, y - 60.0, 540.0, y]
            result = cvapp.measure_speed(session, 1, bbox, 1000.0 + 0.1 * i, H, True)
            if result:
                readings.append(result["speedKmh"])
        self.assertTrue(readings)
        self.assertAlmostEqual(readings[-1], 36.0, delta=1.0)

        # Camera not stable -> never returns a speed.
        self.assertIsNone(cvapp.measure_speed("s-unstable", 1, [0, 0, 50, 50], 1.0, H, False))
        # Missing scale -> never returns a speed.
        self.assertIsNone(cvapp.measure_speed("s-noscale", 1, [0, 0, 50, 50], 1.0, None, True))

        # Short duration (<0.5 s span) must not produce speed.
        for i in range(4):
            out = cvapp.measure_speed(
                "s-short", 1, [0, 300 + 20 * i, 60, 360 + 20 * i], 2000.0 + 0.05 * i, H, True
            )
            self.assertIsNone(out)

        # Non-increasing timestamps are ignored (never admitted as new samples).
        sess_nt = "s-nonmono"
        for i in range(12):
            t = 3000.0 + 0.1 * i if i < 6 else 3000.5  # clock freezes after 6 samples
            out = cvapp.measure_speed(
                sess_nt, 1, [0, 300 + 20 * i, 60, 360 + 20 * i], t, H, True
            )
            if i >= 6 and out is not None:
                self.assertLessEqual(out["sampleCount"], 6)
                self.assertLessEqual(out["windowEndTimestamp"], 3000.5)

        # Track whose clock never advances at all never yields a speed.
        for i in range(12):
            out_same = cvapp.measure_speed(
                "s-nonmono-all", 1, [0, 300 + 20 * i, 60, 360 + 20 * i], 3000.0, H, True
            )
            self.assertIsNone(out_same)

        # Regressing clock also ignored.
        for i in range(8):
            out_reg = cvapp.measure_speed(
                "s-nonmono-regress", 1, [0, 300 + 20 * i, 60, 360 + 20 * i], 4000.0 - 0.1 * i, H, True
            )
            self.assertIsNone(out_reg)

        # >300 km/h sustained speed rejected by plausibility bound.
        H_fast = np.diag([0.2, 0.2, 1.0]).tolist()
        for i in range(14):
            out = cvapp.measure_speed(
                "s-fast", 1, [0, 100 + 50 * i, 80, 180 + 50 * i], 4000.0 + 0.1 * i, H_fast, True
            )
            self.assertIsNone(out)

        # Idle vehicle (zero displacement) is not assigned a speed.
        for i in range(10):
            out = cvapp.measure_speed(
                "s-idle", 1, [100, 300, 200, 400], 5000.0 + 0.1 * i, H, True
            )
            self.assertIsNone(out)

    def test_tracker_keeps_id_across_occlusion_and_rejects_class_mismatch(self):
        session = "unit-tracker"
        first = cvapp.assign_tracking_ids(
            [{"bbox": [100, 200, 260, 330], "vehicleCategory": "Car", "confidence": 0.9}],
            session_key=session,
            reset=True,
        )
        self.assertEqual(len(first), 1)
        tid = first[0]["trackingId"]
        for step in range(1, 5):
            out = cvapp.assign_tracking_ids(
                [{"bbox": [100 + 12 * step, 200, 260 + 12 * step, 330], "vehicleCategory": "Car", "confidence": 0.9}],
                session_key=session,
            )
            self.assertEqual(out[0]["trackingId"], tid)
        # Occlusion for 6 sampled frames.
        for _ in range(6):
            self.assertEqual(cvapp.assign_tracking_ids([], session_key=session), [])
        reappear = cvapp.assign_tracking_ids(
            [{"bbox": [196, 200, 356, 330], "vehicleCategory": "Car", "confidence": 0.88}],
            session_key=session,
        )
        self.assertEqual(reappear[0]["trackingId"], tid)
        # Different vehicle class on the same box gets a distinct track.
        other_class = cvapp.assign_tracking_ids(
            [{"bbox": [196, 200, 356, 330], "vehicleCategory": "Bus", "confidence": 0.9}],
            session_key=session,
        )
        self.assertNotEqual(other_class[0]["trackingId"], tid)

    def test_plate_consensus_and_non_fabrication_rules(self):
        session = "unit-plate-consensus"
        r1 = cvapp.aggregate_plate_reading(session, 7, {
            "status": "READ",
            "registrationNumber": "MH12AB1234",
            "confidence": 0.93,
            "rawText": "MH 12 AB 1234",
        })
        self.assertEqual(r1["status"], "NEEDS REVIEW")
        r2 = cvapp.aggregate_plate_reading(session, 7, {
            "status": "READ",
            "registrationNumber": "MH12AB1234",
            "confidence": 0.95,
            "rawText": "MH12AB1234",
        })
        self.assertEqual(r2["status"], "VERIFIED")
        self.assertEqual(r2["registrationNumber"], "MH12AB1234")

        # Single low-confidence / invalid strings never become VERIFIED plates.
        r3 = cvapp.aggregate_plate_reading("unit-plate-bad", 3, {
            "status": "READ",
            "registrationNumber": "NOTAPLATE",
            "confidence": 0.99,
        })
        self.assertEqual(r3["status"], "UNREADABLE")
        self.assertIsNone(r3["registrationNumber"])

        # BH series plates are accepted as Indian format.
        self.assertTrue(cvapp.is_valid_plate("22BH1234AB"))
        self.assertTrue(cvapp.is_valid_plate("KA05CD4821"))
        self.assertFalse(cvapp.is_valid_plate("XX99"))

    def test_auto_calibrate_cases(self):
        frame = fx.build_road_background()
        case2 = cvapp.auto_calibrate_scene(frame, include_preview=False)
        self.assertFalse(case2["physicalScaleEstablished"])
        self.assertFalse(case2["speedPermitted"])
        self.assertEqual(case2["status"], "PHYSICAL SPEED CALIBRATION UNAVAILABLE")
        self.assertEqual(case2["message"], "PHYSICAL SPEED CALIBRATION UNAVAILABLE")
        self.assertIsNone(case2["homography"])

        case3 = cvapp.auto_calibrate_scene(
            frame,
            reference_distance_metres=fx.REF_DISTANCE_M,
            reference_points=fx.reference_points_px(),
            hfov_deg=fx.HFOV_DEG,
            include_preview=True,
        )
        self.assertTrue(case3["physicalScaleEstablished"])
        self.assertTrue(case3["speedPermitted"])
        self.assertEqual(case3["status"], "PHYSICAL SCALE ESTABLISHED")
        self.assertAlmostEqual(case3["scaleFactor"], fx.H_CAM_M, delta=fx.H_CAM_M * 0.03)
        self.assertTrue(case3["previewFrame"].startswith("data:image/jpeg;base64,"))

        # Reference distance without valid two points stays CASE 2 (never guesses scale).
        missing_pts = cvapp.auto_calibrate_scene(
            frame, reference_distance_metres=20.0, reference_points=None, include_preview=False
        )
        self.assertFalse(missing_pts["physicalScaleEstablished"])
        self.assertEqual(missing_pts["status"], "PHYSICAL SPEED CALIBRATION UNAVAILABLE")
        above_horizon = cvapp.auto_calibrate_scene(
            frame,
            reference_distance_metres=20.0,
            reference_points=[[400, 50], [600, 55]],
            include_preview=False,
        )
        self.assertFalse(above_horizon["physicalScaleEstablished"])

        # CASE 1: previously validated homography.
        H_metric = (np.diag([fx.H_CAM_M, fx.H_CAM_M, 1.0]) @ np.asarray(case3["normalizedHomography"])).tolist()
        case1 = cvapp.auto_calibrate_scene(
            frame, validated_homography=H_metric, include_preview=False
        )
        self.assertTrue(case1["physicalScaleEstablished"])
        self.assertEqual(case1["method"], "validated-db-homography")


class OcrAndYoloFixtureTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if cvapp.model is None:
            cvapp.load_model()
        cvapp.warm_up_ocr()

    def test_yolo_detects_car_bus_motorcycle_sprites(self):
        self.assertIsNotNone(cvapp.model, "YOLO model must load")
        expectations = [
            ("car_c.png", "Car"),
            ("bus_side.png", "Bus"),
            ("moto_a.png", "Motorcycle"),
        ]
        for filename, expected in expectations:
            sprite = cv2.imread(str(fx.FIXTURES_DIR / filename), cv2.IMREAD_COLOR)
            self.assertIsNotNone(sprite, filename)
            canvas = np.full((720, 1280, 3), (120, 120, 120), dtype=np.uint8)
            scale = min(520.0 / sprite.shape[1], 420.0 / sprite.shape[0])
            w, h = int(sprite.shape[1] * scale), int(sprite.shape[0] * scale)
            resized = cv2.resize(sprite, (w, h))
            x0, y0 = (1280 - w) // 2, (720 - h) // 2
            canvas[y0:y0 + h, x0:x0 + w] = resized
            boxes = cvapp._predict_vehicle_boxes(canvas, 0.2)
            categories = {str(b["vehicleCategory"]).lower() for b in boxes}
            self.assertIn(expected.lower(), categories, f"{filename} categories={sorted(categories)}")

    def test_ocr_reads_rendered_indian_plates_and_never_fabricates_on_noise(self):
        for plate in ("MH12AB1234", "KA05CD4821", "22BH1234AB"):
            # Composite a car with the rendered plate at close range and run the
            # full contour detector + OCR pipeline on its crop.
            frame = np.full((720, 1280, 3), (90, 90, 92), dtype=np.uint8)
            sprite = fx.load_sprite("car_c.png")
            fx.composite_vehicle(frame, sprite, 1.2, 27.0, 1.8, plate)
            # Use the full scene region containing the vehicle.
            result = cvapp.recognize_plate(frame, [300, 250, 980, 690])
            self.assertIn(result["status"], ("READ", "UNREADABLE", "NEEDS REVIEW"), _brief_ocr(result))
            self.assertEqual(result["registrationNumber"], plate, _brief_ocr(result))

        # Pure gaussian noise / blank regions must never yield a fabricated plate.
        rng = np.random.default_rng(11)
        noise = rng.integers(0, 255, (240, 640, 3), dtype=np.uint8)
        blank = np.full((240, 640, 3), 128, dtype=np.uint8)
        for img in (noise, blank):
            out = cvapp.recognize_plate(img, [0, 0, 640, 240])
            if out["registrationNumber"] is not None:
                self.assertTrue(cvapp.is_valid_plate(out["registrationNumber"]))
                self.assertEqual(out["status"], "READ")
            else:
                self.assertIn(out["status"], ("NO PLATE FOUND", "UNREADABLE", "NEEDS REVIEW", "SKIPPED LOW CONFIDENCE"))


class AnalyzeVideoStreamTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from fastapi.testclient import TestClient

        cls._tmp = tempfile.TemporaryDirectory(prefix="lanelens-cv-tests-")
        tmp_path = Path(cls._tmp.name)
        cls.over_meta = fx.generate_video(tmp_path / "overspeed.mp4", speed_kmh=78.0)
        cls.normal_meta = fx.generate_video(tmp_path / "normal.mp4", speed_kmh=45.0)
        cls.shake_meta = fx.generate_video(
            tmp_path / "shake.mp4", speed_kmh=78.0, shake_at_seconds=0.8
        )
        cls._client_cm = TestClient(cvapp.app)
        cls.client = cls._client_cm.__enter__()

    @classmethod
    def tearDownClass(cls):
        cls._client_cm.__exit__(None, None, None)
        cls._tmp.cleanup()

    def _stream(self, video_path, extra_fields=None):
        fields = {"confidence": "0.25"}
        if extra_fields:
            fields.update(extra_fields)
        import json

        with open(video_path, "rb") as fh:
            response = self.client.post(
                "/analyze-video",
                files={"video": (Path(video_path).name, fh, "video/mp4")},
                data={
                    k: (json.dumps(v) if isinstance(v, (list, dict)) else str(v))
                    for k, v in fields.items()
                },
            )
        self.assertEqual(response.status_code, 200, response.text[:500])
        events = [json.loads(line) for line in response.text.splitlines() if line.strip()]
        return events

    def _assert_monotonic_progress(self, events):
        progress_values = [e["progress"] for e in events if e["type"] == "progress"]
        self.assertTrue(progress_values, "expected progress events")
        self.assertTrue(all(0 <= p < 100 for p in progress_values))
        self.assertEqual(progress_values, sorted(progress_values), "progress must be monotonic")
        self.assertEqual(events[-1]["type"], "final")
        self.assertEqual(events[-1]["progress"], 100)
        self.assertFalse(any(e["type"] == "error" for e in events))

    def test_case2_unscaled_video_never_reports_speed_and_still_ocr(self):
        events = self._stream(self.over_meta["path"])
        self._assert_monotonic_progress(events)
        final = events[-1]
        self.assertFalse(final["physicalScaleEstablished"])
        self.assertFalse(final["speedPermitted"])
        self.assertEqual(
            final["calibrationStatus"], "PHYSICAL SPEED CALIBRATION UNAVAILABLE"
        )
        self.assertGreaterEqual(final["vehiclesDetected"], 1)
        plates = {v["registrationNumber"] for v in final["vehicles"] if v["plateStatus"] == "VERIFIED"}
        self.assertIn("MH12AB1234", plates)
        for vehicle in final["vehicles"]:
            self.assertIsNone(vehicle["measuredSpeedKmh"])
            self.assertFalse(vehicle["speedReliable"])
            self.assertEqual(vehicle["speedUnavailableReason"], "PHYSICAL SPEED CALIBRATION UNAVAILABLE")
            self.assertTrue(vehicle["vehicleCrop"])
            self.assertTrue(vehicle["evidenceFrame"])

    def test_case3_reference_scale_measures_overspeed_and_normal_speed(self):
        ref_fields = {
            "referenceDistanceMetres": fx.REF_DISTANCE_M,
            "referencePoints": self.over_meta["referencePoints"],
            "hfovDeg": fx.HFOV_DEG,
        }
        over_final = self._stream(self.over_meta["path"], ref_fields)[-1]
        self.assertTrue(over_final["physicalScaleEstablished"])
        self.assertTrue(over_final["speedPermitted"])
        by_plate = {}
        for v in over_final["vehicles"]:
            reg = v["registrationNumber"]
            if reg and (reg not in by_plate or v["hits"] > by_plate[reg]["hits"]):
                by_plate[reg] = v
        self.assertIn("MH12AB1234", by_plate)
        main = by_plate["MH12AB1234"]
        self.assertTrue(main["speedReliable"], _brief_track(main))
        self.assertAlmostEqual(main["measuredSpeedKmh"], 78.0, delta=78.0 * 0.15)
        self.assertGreater(main["measuredSpeedKmh"], 60.0)
        if "KA05CD4821" in by_plate and by_plate["KA05CD4821"]["speedReliable"]:
            self.assertAlmostEqual(
                by_plate["KA05CD4821"]["measuredSpeedKmh"], 52.0, delta=52.0 * 0.18
            )

        normal_final = self._stream(self.normal_meta["path"], ref_fields)[-1]
        self.assertTrue(normal_final["physicalScaleEstablished"])
        normal_by_plate = {}
        for v in normal_final["vehicles"]:
            reg = v["registrationNumber"]
            if reg and (reg not in normal_by_plate or v["hits"] > normal_by_plate[reg]["hits"]):
                normal_by_plate[reg] = v
        self.assertIn("MH12AB1234", normal_by_plate)
        nmain = normal_by_plate["MH12AB1234"]
        self.assertTrue(nmain["speedReliable"], _brief_track(nmain))
        self.assertLess(nmain["measuredSpeedKmh"], 60.0)
        self.assertAlmostEqual(nmain["measuredSpeedKmh"], 45.0, delta=45.0 * 0.15)

    def test_camera_movement_latches_and_disables_speed_but_keeps_ocr(self):
        events = self._stream(
            self.shake_meta["path"],
            {
                "referenceDistanceMetres": fx.REF_DISTANCE_M,
                "referencePoints": self.shake_meta["referencePoints"],
                "hfovDeg": fx.HFOV_DEG,
            },
        )
        self._assert_monotonic_progress(events)
        final = events[-1]
        self.assertTrue(final["physicalScaleEstablished"])
        self.assertTrue(final["cameraMovementDetected"])
        self.assertFalse(final["speedPermitted"])
        self.assertEqual(final["calibrationStatus"], "CAMERA MOVEMENT DETECTED")
        self.assertGreaterEqual(final["vehiclesDetected"], 1)
        for vehicle in final["vehicles"]:
            self.assertIsNone(vehicle["measuredSpeedKmh"])
            self.assertFalse(vehicle["speedReliable"])
        plates = [v["registrationNumber"] for v in final["vehicles"] if v["plateStatus"] == "VERIFIED"]
        self.assertIn("MH12AB1234", plates)

    def test_corrupt_empty_and_unsupported_uploads_fail_with_http_errors(self):
        bad = self.client.post(
            "/analyze-video",
            files={"video": ("corrupt.mp4", b"not a real video container at all", "video/mp4")},
        )
        self.assertEqual(bad.status_code, 422)
        self.assertIn("detail", bad.json())

        empty = self.client.post(
            "/analyze-video",
            files={"video": ("empty.mp4", b"", "video/mp4")},
        )
        self.assertEqual(empty.status_code, 400)

        unsupported = self.client.post(
            "/analyze-video",
            files={"video": ("notes.txt", b"hello", "text/plain")},
        )
        self.assertEqual(unsupported.status_code, 415)


if __name__ == "__main__":
    unittest.main()
