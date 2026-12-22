import os
import tempfile
import base64
import json
import re
import time
from datetime import datetime
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

app = FastAPI(title="LaneLens Computer Vision Service")

_cors_origins = [
    origin.strip()
    for origin in os.getenv("LANELENS_CV_CORS_ORIGIN", "").split(",")
    if origin.strip()
]
if _cors_origins:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=_cors_origins,
        allow_methods=["POST", "GET"],
        allow_headers=["Content-Type", "Authorization"],
    )

MODEL_NAME = os.getenv("LANELENS_YOLO_MODEL", "yolo11n.pt")
model = None
ocr_model = None
ocr_backend_name = None
track_states = {}
camera_motion_states = {}


def iou(first, second):
    x1 = max(first[0], second[0])
    y1 = max(first[1], second[1])
    x2 = min(first[2], second[2])
    y2 = min(first[3], second[3])
    intersection = max(0, x2 - x1) * max(0, y2 - y1)
    first_area = max(0, first[2] - first[0]) * max(0, first[3] - first[1])
    second_area = max(0, second[2] - second[0]) * max(0, second[3] - second[1])
    union = first_area + second_area - intersection
    return intersection / union if union else 0


def get_track_state(session_key):
    if session_key not in track_states:
        track_states[session_key] = {
            "next_id": 1,
            "tracks": {},
            "history": {},
            "track_last_seen": {},
            "frame_number": 0,
        }
    return track_states[session_key]


def get_camera_motion_state(session_key):
    if session_key not in camera_motion_states:
        camera_motion_states[session_key] = {
            "previous_frame": None,
            "movement_streak": 0,
            "stable_streak": 0,
        }
    return camera_motion_states[session_key]


def assign_tracking_ids(boxes, session_key="default", reset=False):
    track_state = get_track_state(session_key)
    if reset:
        track_state["next_id"] = 1
        track_state["tracks"] = {}
        track_state["history"] = {}
        track_state["track_last_seen"] = {}
        track_state["plates"] = {}
        track_state["frame_number"] = 0

    tracked = []
    matched_track_ids = set()
    track_state["frame_number"] += 1
    current_frame = track_state["frame_number"]
    for box_data in boxes:
        box = box_data["bbox"]
        best_id = None
        best_score = 0.0
        for track_id, previous_box in track_state["tracks"].items():
            if track_id in matched_track_ids:
                continue
            overlap = iou(box, previous_box)
            current_center = (
                (box[0] + box[2]) / 2,
                (box[1] + box[3]) / 2,
            )
            previous_center = (
                (previous_box[0] + previous_box[2]) / 2,
                (previous_box[1] + previous_box[3]) / 2,
            )
            center_distance = float(np.linalg.norm(
                np.asarray(current_center) - np.asarray(previous_center)
            ))
            current_width = max(1.0, box[2] - box[0])
            previous_width = max(1.0, previous_box[2] - previous_box[0])
            current_height = max(1.0, box[3] - box[1])
            previous_height = max(1.0, previous_box[3] - previous_box[1])
            scale_ratio = min(
                current_width / previous_width,
                previous_width / current_width,
                current_height / previous_height,
                previous_height / current_height,
            )
            max_distance = max(
                current_width,
                previous_width,
                current_height,
                previous_height,
            ) * 1.8
            distance_match = (
                center_distance <= max_distance and
                scale_ratio >= 0.45
            )
            score = overlap
            if distance_match:
                score = max(score, 0.25 + (1 - center_distance / max_distance) * 0.35)
            if score > best_score and (overlap >= 0.2 or distance_match):
                best_score = score
                best_id = track_id
        if best_id is None:
            best_id = track_state["next_id"]
            track_state["next_id"] += 1
        matched_track_ids.add(best_id)
        track_state["tracks"][best_id] = box
        track_state["track_last_seen"][best_id] = current_frame
        tracked.append({**box_data, "trackingId": int(best_id)})

    expired = [
        track_id
        for track_id in track_state["tracks"]
        if track_id not in matched_track_ids
        and current_frame - track_state["track_last_seen"].get(track_id, current_frame) > 10
    ]
    for track_id in expired:
        del track_state["tracks"][track_id]
        track_state["track_last_seen"].pop(track_id, None)
    return tracked


def parse_timestamp(value):
    if isinstance(value, (int, float)):
        return float(value)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            pass
    return time.time()


def detect_camera_movement(session_key, frame, foreground_boxes=None):
    state = get_camera_motion_state(session_key)
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    gray = cv2.resize(gray, (320, 180), interpolation=cv2.INTER_AREA)
    gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
    previous = state["previous_frame"]
    state["previous_frame"] = gray

    def result(status, detected, translation=None, rotation=None, scale=None, inliers=0):
        return {
            "status": status,
            "detected": detected,
            "translationPixels": round(translation, 3) if translation is not None else None,
            "rotationDegrees": round(rotation, 3) if rotation is not None else None,
            "scaleChange": round(scale, 3) if scale is not None else None,
            "inlierCount": int(inliers),
        }

    if previous is None:
        state["movement_streak"] = 0
        state["stable_streak"] = 0
        return result("INSUFFICIENT DATA", None)

    mask = np.full(gray.shape, 255, dtype=np.uint8)
    for box in foreground_boxes or []:
        x1, y1, x2, y2 = box
        width = max(1.0, x2 - x1)
        height = max(1.0, y2 - y1)
        scale_x = gray.shape[1] / max(1.0, frame.shape[1])
        scale_y = gray.shape[0] / max(1.0, frame.shape[0])
        margin_x = width * scale_x * 0.08
        margin_y = height * scale_y * 0.08
        left = max(0, int((x1 * scale_x) - margin_x))
        top = max(0, int((y1 * scale_y) - margin_y))
        right = min(gray.shape[1], int((x2 * scale_x) + margin_x))
        bottom = min(gray.shape[0], int((y2 * scale_y) + margin_y))
        cv2.rectangle(mask, (left, top), (right, bottom), 0, thickness=-1)

    previous_points = cv2.goodFeaturesToTrack(
        previous,
        maxCorners=220,
        qualityLevel=0.01,
        minDistance=7,
        blockSize=7,
        mask=mask,
    )
    if previous_points is None:
        state["movement_streak"] = 0
        state["stable_streak"] = 0
        return result("INSUFFICIENT DATA", None)

    current_points, status, errors = cv2.calcOpticalFlowPyrLK(
        previous,
        gray,
        previous_points,
        None,
        winSize=(21, 21),
        maxLevel=3,
        criteria=(cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 30, 0.01),
    )
    if current_points is None or status is None:
        state["movement_streak"] = 0
        state["stable_streak"] = 0
        return result("INSUFFICIENT DATA", None)

    valid = status.ravel() == 1
    if errors is not None:
        valid &= errors.ravel() < 25
    previous_valid = previous_points.reshape(-1, 2)[valid]
    current_valid = current_points.reshape(-1, 2)[valid]
    if len(previous_valid) < 12:
        state["movement_streak"] = 0
        state["stable_streak"] = 0
        return result("INSUFFICIENT DATA", None, inliers=len(previous_valid))

    affine, inliers = cv2.estimateAffinePartial2D(
        previous_valid,
        current_valid,
        method=cv2.RANSAC,
        ransacReprojThreshold=1.8,
        maxIters=1200,
        confidence=0.995,
        refineIters=10,
    )
    inlier_count = int(inliers.sum()) if inliers is not None else 0
    inlier_ratio = inlier_count / max(1, len(previous_valid))
    if affine is None or inlier_count < 12 or inlier_ratio < 0.55:
        state["movement_streak"] = 0
        state["stable_streak"] = 0
        return result("INSUFFICIENT DATA", None, inliers=inlier_count)

    translation = float(np.linalg.norm(affine[:, 2]))
    rotation = float(np.degrees(np.arctan2(affine[1, 0], affine[0, 0])))
    scale = float(np.sqrt(affine[0, 0] ** 2 + affine[1, 0] ** 2))
    scale_change = abs(scale - 1.0)
    movement_candidate = (
        translation > 2.0 or abs(rotation) > 1.0 or scale_change > 0.05
    )

    if movement_candidate:
        state["movement_streak"] += 1
        state["stable_streak"] = 0
        if state["movement_streak"] >= 2:
            return result(
                "MOVEMENT DETECTED",
                True,
                translation,
                rotation,
                scale_change,
                inlier_count,
            )
        return result(
            "MOTION UNCONFIRMED",
            None,
            translation,
            rotation,
            scale_change,
            inlier_count,
        )

    state["movement_streak"] = 0
    state["stable_streak"] += 1
    return result(
        "STABLE",
        False,
        translation,
        rotation,
        scale_change,
        inlier_count,
    )


def validate_quadrilateral(points, label, maximum_dimension=1000.0):
    array = np.asarray(points, dtype=np.float64)
    if array.shape != (4, 2) or np.any(~np.isfinite(array)):
        raise HTTPException(
            status_code=400,
            detail=f"{label} must contain exactly four finite 2D points.",
        )
    if len(np.unique(array, axis=0)) != 4:
        raise HTTPException(status_code=400, detail=f"{label} contains duplicate points.")
    contour = array.reshape((-1, 1, 2)).astype(np.float32)
    area = abs(float(cv2.contourArea(contour)))
    if area < 1e-6:
        raise HTTPException(status_code=422, detail=f"{label} is degenerate.")
    if not cv2.isContourConvex(contour):
        raise HTTPException(
            status_code=422,
            detail=f"{label} is not a valid convex quadrilateral.",
        )
    if np.max(np.ptp(array, axis=0)) > maximum_dimension:
        raise HTTPException(
            status_code=422,
            detail=f"{label} contains unreasonable dimensions.",
        )
    return array


def transform_ground_point(point, homography):
    if homography is None:
        return None
    matrix = np.asarray(homography, dtype=np.float32)
    if matrix.shape != (3, 3):
        return None
    transformed = cv2.perspectiveTransform(
        np.asarray([[[point[0], point[1]]]], dtype=np.float32),
        matrix,
    )
    return transformed[0][0].tolist()


def measure_speed(
    session_key,
    tracking_id,
    bbox,
    timestamp,
    homography,
    camera_stable,
):
    if not camera_stable or homography is None:
        return None
    state = get_track_state(session_key)
    ground_point = transform_ground_point(
        ((bbox[0] + bbox[2]) / 2, bbox[3]),
        homography,
    )
    if ground_point is None:
        return None
    history = state["history"].setdefault(int(tracking_id), [])
    history.append((parse_timestamp(timestamp), ground_point))
    history[:] = history[-20:]
    if len(history) < 5:
        return None

    first_time, first_point = history[0]
    last_time, last_point = history[-1]
    elapsed = last_time - first_time
    distance = float(np.linalg.norm(np.asarray(last_point) - np.asarray(first_point)))
    if elapsed < 0.5 or distance < 1.0:
        return None

    segment_speeds = []
    for (first_timestamp, first), (second_timestamp, second) in zip(history, history[1:]):
        segment_time = second_timestamp - first_timestamp
        if segment_time <= 0:
            continue
        segment_distance = float(np.linalg.norm(np.asarray(second) - np.asarray(first)))
        segment_speeds.append((segment_distance / segment_time) * 3.6)
    if len(segment_speeds) < 4:
        return None
    median_speed = float(np.median(segment_speeds))
    variation = float(np.std(segment_speeds) / max(median_speed, 0.01))
    if median_speed <= 0 or median_speed > 350 or variation > 0.25:
        return None

    confidence = min(
        0.99,
        0.45 + (min(len(history), 10) / 10 * 0.35) + (0.20 * (1 - variation)),
    )
    return {
        "trackingId": int(tracking_id),
        "speedKmh": round(median_speed, 1),
        "confidence": round(confidence, 3),
        "reliable": True,
        "distanceMetres": round(distance, 2),
        "elapsedSeconds": round(elapsed, 2),
        "measurementMethod": "Homography ground-plane displacement",
    }


def crop_to_base64(frame, bbox, margin=0.0):
    height, width = frame.shape[:2]
    x1 = max(0, int(bbox[0] - (bbox[2] - bbox[0]) * margin))
    y1 = max(0, int(bbox[1] - (bbox[3] - bbox[1]) * margin))
    x2 = min(width, int(bbox[2] + (bbox[2] - bbox[0]) * margin))
    y2 = min(height, int(bbox[3] + (bbox[3] - bbox[1]) * margin))
    crop = frame[y1:y2, x1:x2]
    if crop.size == 0:
        return None
    success, encoded = cv2.imencode(".jpg", crop)
    if not success:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")


def normalize_registration(value):
    return re.sub(r"[^A-Z0-9]", "", str(value).upper())


INDIAN_PLATE_PATTERN = re.compile(r"^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$")


def encode_crop(crop):
    if crop is None or crop.size == 0:
        return None
    success, encoded = cv2.imencode(".jpg", crop)
    if not success:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")


def improve_plate_crop(crop):
    if crop is None or crop.size == 0:
        return None
    scale = max(1.0, 320.0 / max(crop.shape[1], 1))
    resized = cv2.resize(crop, None, fx=scale, fy=scale, interpolation=cv2.INTER_CUBIC)
    lab = cv2.cvtColor(resized, cv2.COLOR_BGR2LAB)
    l_channel, a_channel, b_channel = cv2.split(lab)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    enhanced = cv2.merge((clahe.apply(l_channel), a_channel, b_channel))
    enhanced = cv2.cvtColor(enhanced, cv2.COLOR_LAB2BGR)
    blur = cv2.GaussianBlur(enhanced, (3, 3), 0)
    sharpen = cv2.addWeighted(enhanced, 1.6, blur, -0.6, 0)
    return sharpen


def detect_plate_candidates(frame, bbox, margin=0.04):
    height, width = frame.shape[:2]
    x1 = max(0, int(bbox[0] - (bbox[2] - bbox[0]) * margin))
    y1 = max(0, int(bbox[1] - (bbox[3] - bbox[1]) * margin))
    x2 = min(width, int(bbox[2] + (bbox[2] - bbox[0]) * margin))
    y2 = min(height, int(bbox[3] + (bbox[3] - bbox[1]) * margin))
    vehicle_crop = frame[y1:y2, x1:x2]
    if vehicle_crop.size == 0:
        return []

    candidates = []
    crop_height, crop_width = vehicle_crop.shape[:2]
    regions = [vehicle_crop]
    if crop_height >= 80:
        regions.insert(0, vehicle_crop[int(crop_height * 0.38):, :])

    for region_index, region in enumerate(regions):
        if region.size == 0:
            continue
        gray = cv2.cvtColor(region, cv2.COLOR_BGR2GRAY)
        gray = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
        blurred = cv2.GaussianBlur(gray, (5, 5), 0)
        threshold = cv2.adaptiveThreshold(
            blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 31, 9
        )
        kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (9, 3))
        morphed = cv2.morphologyEx(threshold, cv2.MORPH_CLOSE, kernel, iterations=2)
        contours, _ = cv2.findContours(morphed, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        region_area = float(region.shape[0] * region.shape[1])
        for contour in contours:
            x, y, w, h = cv2.boundingRect(contour)
            area = float(w * h)
            aspect = w / max(h, 1)
            if area < region_area * 0.012 or area < 180:
                continue
            if not 1.6 <= aspect <= 6.5 or h < 10 or w < 32:
                continue
            offset_y = int(crop_height * 0.38) if region_index == 0 and len(regions) > 1 else 0
            abs_box = [x1 + x, y1 + offset_y + y, x1 + x + w, y1 + offset_y + y + h]
            plate = frame[max(0, abs_box[1]):min(height, abs_box[3]), max(0, abs_box[0]):min(width, abs_box[2])]
            if plate.size == 0:
                continue
            candidates.append({
                "bbox": abs_box,
                "crop": plate,
                "score": area / region_area,
            })

    candidates.sort(key=lambda item: item["score"], reverse=True)
    return candidates[:4]


def load_ocr_backend():
    global ocr_model, ocr_backend_name
    if ocr_model is not None:
        return ocr_model, ocr_backend_name
    errors = []
    try:
        from paddleocr import PaddleOCR

        ocr_model = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
        ocr_backend_name = "PaddleOCR"
        return ocr_model, ocr_backend_name
    except Exception as exc:
        errors.append(f"PaddleOCR: {exc}")
    try:
        import easyocr

        ocr_model = easyocr.Reader(["en"], gpu=False)
        ocr_backend_name = "EasyOCR"
        return ocr_model, ocr_backend_name
    except Exception as exc:
        errors.append(f"EasyOCR: {exc}")
    return None, "; ".join(errors)


def ocr_status():
    engine, detail = load_ocr_backend()
    return {
        "status": "AVAILABLE" if engine is not None else "NOT CONFIGURED",
        "engine": ocr_backend_name if engine is not None else None,
        "supportedFormats": ["INDIAN"],
        "reason": None if engine is not None else detail,
        "policy": "No plate characters are guessed or silently corrected.",
    }


def extract_ocr_text(engine, backend_name, crop):
    candidates = []
    if backend_name == "PaddleOCR":
        result = engine.ocr(crop, cls=True)
        for line in result or []:
            for item in line or []:
                if len(item) >= 2:
                    candidates.append((str(item[1][0]), float(item[1][1])))
    elif backend_name == "EasyOCR":
        for text, confidence in engine.readtext(crop, detail=1):
            candidates.append((str(text), float(confidence)))
    else:
        return candidates
    normalized_candidates = []
    for text, confidence in candidates:
        normalized = normalize_registration(text)
        if INDIAN_PLATE_PATTERN.fullmatch(normalized):
            normalized_candidates.append({
                "text": text,
                "normalized": normalized,
                "confidence": round(confidence, 3),
            })
    return normalized_candidates


def recognize_plate(frame, bbox):
    candidates = detect_plate_candidates(frame, bbox)
    if not candidates:
        return {
            "status": "NO PLATE FOUND",
            "registrationNumber": None,
            "confidence": None,
            "plateCrop": None,
            "plateBbox": None,
            "engine": None,
            "candidates": [],
        }

    engine, backend_name = load_ocr_backend()
    if engine is None:
        return {
            "status": "UNREADABLE",
            "reason": "No OCR engine is available.",
            "registrationNumber": None,
            "confidence": None,
            "plateCrop": encode_crop(candidates[0]["crop"]),
            "plateBbox": candidates[0]["bbox"],
            "engine": None,
            "candidates": [],
        }

    all_candidates = []
    best = None
    for candidate in candidates:
        crop = improve_plate_crop(candidate["crop"])
        try:
            matches = extract_ocr_text(engine, backend_name, crop)
        except Exception:
            matches = []
        for match in matches:
            score = match["confidence"] * (0.85 + candidate["score"])
            item = {**match, "score": round(score, 3)}
            all_candidates.append(item)
            if best is None or score > best["score"]:
                best = {
                    "registrationNumber": match["normalized"],
                    "confidence": match["confidence"],
                    "score": score,
                    "plateCrop": encode_crop(crop),
                    "plateBbox": candidate["bbox"],
                }
    if best is None:
        return {
            "status": "UNREADABLE",
            "reason": "OCR did not produce a valid Indian registration format.",
            "registrationNumber": None,
            "confidence": None,
            "plateCrop": encode_crop(candidates[0]["crop"]),
            "plateBbox": candidates[0]["bbox"],
            "engine": backend_name,
            "candidates": [],
        }
    return {
        "status": "READ",
        "registrationNumber": best["registrationNumber"],
        "confidence": best["confidence"],
        "plateCrop": best["plateCrop"],
        "plateBbox": best["plateBbox"],
        "engine": backend_name,
        "candidates": all_candidates,
    }


def aggregate_plate_reading(session_key, tracking_id, reading):
    state = get_track_state(session_key)
    readings = state.setdefault("plates", {}).setdefault(int(tracking_id), [])
    if reading and reading.get("status") == "READ" and reading.get("registrationNumber"):
        readings.append({
            "registrationNumber": reading["registrationNumber"],
            "confidence": float(reading.get("confidence") or 0),
        })
        readings[:] = readings[-12:]
    if not readings:
        return {
            "status": reading.get("status", "UNREADABLE") if reading else "UNREADABLE",
            "registrationNumber": None,
            "confidence": None,
            "sampleCount": 0,
            "reason": "No suitable plate reading was available.",
        }
    scores = {}
    for item in readings:
        entry = scores.setdefault(item["registrationNumber"], {"count": 0, "confidence": 0.0})
        entry["count"] += 1
        entry["confidence"] += item["confidence"]
    winner = max(scores.items(), key=lambda pair: (pair[1]["count"], pair[1]["confidence"]))
    registration, stats = winner
    average_confidence = stats["confidence"] / stats["count"]
    share = stats["count"] / len(readings)
    verified = len(readings) >= 2 and stats["count"] >= 2 and share >= 0.6
    return {
        "status": "VERIFIED" if verified else "NEEDS REVIEW",
        "registrationNumber": registration if verified else registration,
        "confidence": round(average_confidence, 3),
        "sampleCount": len(readings),
        "agreement": round(share, 3),
        "reason": None if verified else "Plate readings did not reach multi-frame agreement.",
    }


class ProcessFileRequest(BaseModel):
    videoPath: str
    cameraId: Optional[int] = None
    confidence: float = 0.25
    outputPath: Optional[str] = None
    homography: Optional[list] = None
    cameraStable: bool = False
    sessionId: Optional[str] = None
    startTimestamp: Optional[str] = None


class ValidateMotionFileRequest(BaseModel):
    videoPath: str
    cameraId: Optional[int] = None
    videoIdentifier: str


class DetectFrameRequest(BaseModel):
    image: str
    cameraId: Optional[int] = None
    cameraLabel: str = "Browser webcam"
    confidence: float = 0.25
    timestamp: Optional[str] = None
    sessionId: Optional[str] = None
    cameraStable: bool = False
    calibration: Optional[list] = None


class CalibrateRequest(BaseModel):
    imagePoints: list
    worldPoints: list
    imageWidth: Optional[int] = None
    imageHeight: Optional[int] = None


class TestCalibrationRequest(BaseModel):
    homography: list
    testPoints: list
    referenceDistanceMetres: float
    referenceElapsedSeconds: float
    referenceSpeedKmh: Optional[float] = None
    independentElapsedSeconds: Optional[float] = None


@app.on_event("startup")
def load_model() -> None:
    global model
    try:
        from ultralytics import YOLO

        model_path = Path(MODEL_NAME)
        if not model_path.exists() and "/" not in MODEL_NAME:
            model_path = Path(__file__).resolve().parent / MODEL_NAME
        model = YOLO(str(model_path))
    except Exception as exc:
        model = None
        app.state.model_error = str(exc)


@app.get("/health")
def health():
    if model is None:
        return {
            "status": "degraded",
            "modelLoaded": False,
            "detail": getattr(app.state, "model_error", "YOLO model not loaded"),
        }
    return {"status": "ok", "modelLoaded": True, "model": MODEL_NAME}


@app.get("/ocr-status")
def ocr_status_endpoint():
    return ocr_status()


@app.post("/calibrate")
def calibrate(request: CalibrateRequest):
    try:
        image_points = validate_quadrilateral(
            request.imagePoints,
            "Image quadrilateral",
            maximum_dimension=max(request.imageWidth or 10000, request.imageHeight or 10000),
        )
        world_points = validate_quadrilateral(
            request.worldPoints,
            "World quadrilateral",
            maximum_dimension=1000.0,
        )
        homography, mask = cv2.findHomography(
            image_points,
            world_points,
            method=cv2.RANSAC,
            ransacReprojThreshold=3.0,
        )
        if homography is None or mask is None or int(mask.sum()) < 4:
            raise HTTPException(
                status_code=422,
                detail="Calibration points did not produce a valid homography.",
            )
        projected = cv2.perspectiveTransform(
            image_points.reshape((-1, 1, 2)).astype(np.float32),
            homography,
        ).reshape((-1, 2))
        mean_error = float(np.linalg.norm(projected - world_points, axis=1).mean())
        if mean_error > 0.25:
            raise HTTPException(
                status_code=422,
                detail="Calibration points do not produce a sufficiently accurate homography.",
            )
        return {
            "homography": homography.tolist(),
            "inlierCount": int(mask.sum()),
            "meanReprojectionErrorMetres": round(mean_error, 4),
            "status": "CALIBRATED",
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Invalid calibration: {exc}") from exc


@app.post("/test-calibration")
def test_calibration(request: TestCalibrationRequest):
    try:
        homography = np.asarray(request.homography, dtype=np.float64)
        test_points = np.asarray(request.testPoints, dtype=np.float64)
        if test_points.shape != (2, 2) or np.any(~np.isfinite(test_points)):
            raise HTTPException(status_code=400, detail="Two finite test points are required.")
        if np.linalg.norm(test_points[1] - test_points[0]) < 1e-6:
            raise HTTPException(status_code=422, detail="Test points are identical.")
        if homography.shape != (3, 3) or np.any(~np.isfinite(homography)):
            raise HTTPException(status_code=400, detail="Invalid homography.")
        if request.referenceDistanceMetres <= 0 or request.referenceElapsedSeconds <= 0:
            raise HTTPException(
                status_code=400,
                detail="Reference distance and elapsed time must be positive.",
            )
        first = transform_ground_point(request.testPoints[0], homography)
        second = transform_ground_point(request.testPoints[1], homography)
        if first is None or second is None:
            raise HTTPException(status_code=422, detail="Test points could not be transformed.")
        transformed_distance = float(np.linalg.norm(np.asarray(second) - np.asarray(first)))
        estimated_speed = (
            transformed_distance / request.referenceElapsedSeconds
        ) * 3.6
        distance_derived_speed = (
            request.referenceDistanceMetres / request.referenceElapsedSeconds
        ) * 3.6
        independent_speed = (
            float(request.referenceSpeedKmh)
            if request.referenceSpeedKmh is not None
            else None
        )
        comparison_speed = independent_speed if independent_speed is not None else distance_derived_speed
        if comparison_speed <= 0:
            raise HTTPException(status_code=400, detail="Independent reference speed must be positive.")
        error_percent = abs(estimated_speed - comparison_speed) / comparison_speed * 100

        timing_error_percent = None
        if request.independentElapsedSeconds is not None:
            independent_elapsed = float(request.independentElapsedSeconds)
            if independent_elapsed <= 0:
                raise HTTPException(status_code=400, detail="Independent elapsed time must be positive.")
            timing_error_percent = abs(
                independent_elapsed - request.referenceElapsedSeconds
            ) / request.referenceElapsedSeconds * 100

        failures = []
        if independent_speed is None:
            failures.append("An independently measured reference speed is required.")
        if error_percent > 10.0:
            failures.append(f"Relative speed error {error_percent:.2f}% exceeds the 10% tolerance.")
        if timing_error_percent is not None and timing_error_percent > 10.0:
            failures.append(
                f"Independent elapsed-time difference {timing_error_percent:.2f}% exceeds the 10% tolerance."
            )
        passed = len(failures) == 0
        return {
            "estimatedSpeedKmh": round(estimated_speed, 2),
            "referenceSpeedKmh": round(comparison_speed, 2),
            "distanceDerivedSpeedKmh": round(distance_derived_speed, 2),
            "errorPercent": round(error_percent, 2),
            "timingErrorPercent": (
                round(timing_error_percent, 2) if timing_error_percent is not None else None
            ),
            "passed": passed,
            "status": "PASS" if passed else "FAIL",
            "failureReason": "; ".join(failures) if failures else None,
            "transformedDistanceMetres": round(transformed_distance, 3),
            "referenceDistanceMetres": request.referenceDistanceMetres,
            "referenceElapsedSeconds": request.referenceElapsedSeconds,
            "independentElapsedSeconds": request.independentElapsedSeconds,
            "independentReferenceSpeedSupplied": independent_speed is not None,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=422, detail=f"Invalid calibration test: {exc}") from exc


@app.post("/detect-frame")
def detect_frame(request: DetectFrameRequest):
    if model is None:
        raise HTTPException(
            status_code=503,
            detail="YOLO model is not available.",
        )

    try:
        encoded = request.image
        if "," in encoded:
            encoded = encoded.split(",", 1)[1]
        frame = cv2.imdecode(
            np.frombuffer(base64.b64decode(encoded), dtype=np.uint8),
            cv2.IMREAD_COLOR,
        )
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 image frame.")
    if frame is None:
        raise HTTPException(status_code=400, detail="The image frame could not be decoded.")

    session_key = f"{request.cameraId or 'browser'}:{request.sessionId or 'default'}"
    results = model.predict(
        frame,
        conf=max(0.05, min(request.confidence, 0.95)),
        classes=[2, 3, 5, 7],
        verbose=False,
    )
    detections = []
    speed_measurements = []
    frame_boxes = []
    for result in results:
        boxes = result.boxes
        if boxes is None:
            continue
        names = result.names
        for index, (box, confidence_score) in enumerate(
            zip(boxes.xyxy.tolist(), boxes.conf.tolist())
        ):
            cls_id = (
                int(boxes.cls[index].item())
                if boxes.cls is not None and index < len(boxes.cls)
                else -1
            )
            frame_boxes.append({
                "vehicleCategory": names.get(cls_id, str(cls_id)),
                "confidence": round(float(confidence_score), 4),
                "bbox": [round(float(value), 2) for value in box],
            })

    camera_motion = detect_camera_movement(
        session_key,
        frame,
        foreground_boxes=[item["bbox"] for item in frame_boxes],
    )
    camera_stable_for_measurement = (
        request.cameraStable and camera_motion["status"] == "STABLE"
    )
    tracked = assign_tracking_ids(frame_boxes, session_key=session_key)
    plate_aggregates = []
    for detection in tracked:
        measurement = measure_speed(
            session_key,
            detection["trackingId"],
            detection["bbox"],
            request.timestamp,
            request.calibration,
            camera_stable_for_measurement,
        )
        if measurement:
            speed_measurements.append(measurement)
        speed_reason = None
        if not measurement:
            if request.calibration is None:
                speed_reason = "No valid camera calibration was supplied."
            elif camera_motion["status"] != "STABLE":
                speed_reason = f"Camera motion status is {camera_motion['status']}."
            else:
                speed_reason = "Insufficient valid tracked displacement for a reliable speed."
        if detection["confidence"] >= 0.35:
            plate = recognize_plate(frame, detection["bbox"])
        else:
            plate = {
                "status": "SKIPPED LOW CONFIDENCE",
                "registrationNumber": None,
                "confidence": None,
                "plateCrop": None,
                "plateBbox": None,
                "engine": None,
                "candidates": [],
            }
        aggregate = aggregate_plate_reading(session_key, detection["trackingId"], plate)
        detection["vehicleCrop"] = crop_to_base64(frame, detection["bbox"], margin=0.08)
        detection["ocr"] = plate
        detection["plateAggregate"] = aggregate
        detection["speedStatus"] = "AVAILABLE" if measurement else "UNAVAILABLE"
        detection["speedUnavailableReason"] = speed_reason
        plate_aggregates.append({
            "trackingId": detection["trackingId"],
            **aggregate,
        })
        detections.append(detection)

    return {
        "cameraId": request.cameraId,
        "cameraLabel": request.cameraLabel,
        "frameWidth": int(frame.shape[1]),
        "frameHeight": int(frame.shape[0]),
        "detections": detections,
        "speedMeasurements": speed_measurements,
        "plateAggregates": plate_aggregates,
        "calibrated": request.calibration is not None,
        "cameraMotion": camera_motion,
        "cameraMotionStatus": camera_motion["status"],
        "cameraMovementDetected": camera_motion["detected"],
    }


@app.post("/validate-motion-file")
def validate_motion_file(request: ValidateMotionFileRequest):
    video_path = Path(request.videoPath).resolve()
    storage_root = os.getenv("LANELENS_STORAGE_ROOT") or str(Path(__file__).resolve().parents[1] / "server" / "storage")
    if storage_root:
        allowed_root = Path(storage_root).resolve()
        if allowed_root not in video_path.parents:
            raise HTTPException(
                status_code=403,
                detail="Video path is outside the configured storage root.",
            )
    if not video_path.is_file():
        raise HTTPException(status_code=404, detail="Video file was not found.")

    capture = cv2.VideoCapture(str(video_path))
    if not capture.isOpened():
        raise HTTPException(status_code=422, detail="The uploaded file could not be opened.")
    fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
    frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    frame_width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    frame_height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    if fps <= 0 or frame_count <= 0 or frame_width <= 0 or frame_height <= 0:
        capture.release()
        raise HTTPException(
            status_code=422,
            detail="Video metadata is incomplete (fps, frame count, width, or height).",
        )

    session_key = f"validation:{request.cameraId or 'unassociated'}:{request.videoIdentifier}"
    camera_motion_states[session_key] = {
        "previous_frame": None,
        "movement_streak": 0,
        "stable_streak": 0,
    }

    def stream():
        processed_frames = 0
        movement_timestamps = []
        movement_frames = []
        final_status = "NOT TESTED"
        movement_detected = False
        try:
            frame_number = 0
            while True:
                success, frame = capture.read()
                if not success:
                    break
                foreground_boxes = []
                if model is not None:
                    result = model.predict(
                        source=frame,
                        conf=0.25,
                        classes=[2, 3, 5, 7],
                        verbose=False,
                    )[0]
                    if result.boxes is not None:
                        for box in result.boxes.xyxy.tolist():
                            foreground_boxes.append([
                                round(float(value), 2) for value in box
                            ])
                motion = detect_camera_movement(
                    session_key,
                    frame,
                    foreground_boxes=foreground_boxes,
                )
                processed_frames += 1
                timestamp_seconds = (
                    frame_number / fps if fps > 0 else frame_number
                )
                if motion["status"] == "MOVEMENT DETECTED":
                    movement_detected = True
                    movement_timestamps.append(round(timestamp_seconds, 3))
                    movement_frames.append(frame_number)
                final_status = (
                    "CAMERA MOVEMENT DETECTED"
                    if movement_detected
                    else motion["status"]
                )
                progress = (
                    min(99, round(processed_frames / max(1, frame_count) * 100, 1))
                    if frame_count > 0
                    else 0
                )
                yield json.dumps({
                    "type": "progress",
                    "frameNumber": frame_number,
                    "timestampSeconds": round(timestamp_seconds, 3),
                    "cameraMotionStatus": motion["status"],
                    "movementDetected": motion["detected"],
                    "progress": progress,
                    "processedFrames": processed_frames,
                }) + "\n"
                frame_number += 1

            if processed_frames == 0:
                raise RuntimeError("No frames could be decoded from the uploaded video.")

            yield json.dumps({
                "type": "final",
                "status": final_status,
                "movementDetected": movement_detected,
                "movementTimestamps": movement_timestamps,
                "movementFrames": movement_frames,
                "processedFrames": processed_frames,
                "frameCount": processed_frames,
                "fps": round(fps, 3),
                "frameWidth": frame_width,
                "frameHeight": frame_height,
                "progress": 100,
            }) + "\n"
        except Exception as exc:
            yield json.dumps({
                "type": "error",
                "detail": str(exc),
            }) + "\n"
        finally:
            capture.release()

    return StreamingResponse(
        stream(),
        media_type="application/x-ndjson",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@app.post("/process")
async def process_video(
    file: UploadFile = File(...),
    confidence: float = 0.25,
    camera_id: Optional[int] = None,
):
    if model is None:
        raise HTTPException(
            status_code=503,
            detail="YOLO model is not available. Configure LANELENS_YOLO_MODEL before processing.",
        )
    if file.content_type not in {
        "video/mp4",
        "video/webm",
        "video/quicktime",
        "video/x-m4v",
    }:
        raise HTTPException(status_code=415, detail="Unsupported or non-video upload.")

    suffix = Path(file.filename or "").suffix.lower() or ".mp4"
    with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as temporary:
        temporary.write(await file.read())
        video_path = temporary.name

    try:
        capture = cv2.VideoCapture(video_path)
        if not capture.isOpened():
            raise HTTPException(status_code=422, detail="The uploaded file could not be opened as video.")

        fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
        frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        frame_width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        frame_height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        capture.release()

        assign_tracking_ids([], session_key="file", reset=True)
        results = model.predict(
            source=video_path,
            conf=max(0.05, min(confidence, 0.95)),
            classes=[2, 3, 5, 7],
            stream=True,
            verbose=False,
        )

        detections = []
        for frame_number, result in enumerate(results):
            boxes = result.boxes
            if boxes is None:
                continue
            names = result.names
            frame_boxes = []
            for index, (box, confidence_score) in enumerate(zip(boxes.xyxy.tolist(), boxes.conf.tolist())):
                cls_id = int(boxes.cls[index].item()) if boxes.cls is not None and index < len(boxes.cls) else -1
                frame_boxes.append({
                    "vehicleCategory": names.get(cls_id, str(cls_id)),
                    "confidence": round(float(confidence_score), 4),
                    "frameNumber": frame_number,
                    "bbox": [round(float(value), 2) for value in box],
                })
            for tracked in assign_tracking_ids(frame_boxes, session_key="file"):
                detections.append(tracked)

        return JSONResponse(
            {
                "status": "Completed",
                "cameraId": camera_id,
                "video": {
                    "width": frame_width,
                    "height": frame_height,
                    "fps": fps,
                    "frameCount": frame_count,
                },
                "detections": detections,
                "calibrated": False,
                "speedMeasurements": [],
                "limitations": [
                    "No calibrated ground-plane mapping was configured.",
                    "Speed measurements were not generated.",
                    "Registration plates require a separate OCR pass.",
                ],
            }
        )
    finally:
        try:
            os.unlink(video_path)
        except FileNotFoundError:
            pass


@app.post("/process-file")
def process_file(request: ProcessFileRequest):
    if model is None:
        raise HTTPException(
            status_code=503,
            detail="YOLO model is not available. Configure LANELENS_YOLO_MODEL before processing.",
        )

    video_path = Path(request.videoPath).resolve()
    storage_root = os.getenv("LANELENS_STORAGE_ROOT") or str(Path(__file__).resolve().parents[1] / "server" / "storage")
    if storage_root:
        allowed_root = Path(storage_root).resolve()
        if allowed_root not in video_path.parents:
            raise HTTPException(status_code=403, detail="Video path is outside the configured storage root.")
    if not video_path.is_file():
        raise HTTPException(status_code=404, detail="Video file was not found.")

    capture = cv2.VideoCapture(str(video_path))
    if not capture.isOpened():
        raise HTTPException(status_code=422, detail="The uploaded file could not be opened as video.")
    fps = float(capture.get(cv2.CAP_PROP_FPS) or 0)
    frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    frame_width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
    frame_height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
    capture.release()

    confidence = max(0.05, min(request.confidence, 0.95))
    results = model.predict(
        source=str(video_path),
        conf=confidence,
        classes=[2, 3, 5, 7],
        stream=True,
        verbose=False,
    )

    detections = []
    output_path = None
    writer = None
    if request.outputPath:
        output_path = Path(request.outputPath).resolve()
        if Path(storage_root).resolve() not in output_path.parents:
            raise HTTPException(status_code=403, detail="Output path is outside configured storage.")
        output_path.parent.mkdir(parents=True, exist_ok=True)
        writer = cv2.VideoWriter(
            str(output_path),
            cv2.VideoWriter_fourcc(*"mp4v"),
            fps if fps > 0 else 25.0,
            (frame_width, frame_height),
        )
        if not writer.isOpened():
            writer.release()
            writer = None
            output_path = None

    session_key = f"file:{request.cameraId or 0}:{request.sessionId or 'default'}"
    assign_tracking_ids([], session_key=session_key, reset=True)
    base_timestamp = (
        parse_timestamp(request.startTimestamp)
        if request.startTimestamp
        else time.time()
    )
    frame_interval = 1.0 / fps if fps > 0 else 1.0 / 25.0
    speed_measurements = []
    plate_aggregates = []
    low_confidence_detections = []

    for frame_number, result in enumerate(results):
        if writer is not None:
            writer.write(result.plot())
        boxes = result.boxes
        if boxes is None:
            continue
        names = result.names
        frame = getattr(result, "orig_img", None)
        timestamp = base_timestamp + frame_number * frame_interval
        frame_boxes = []
        for index, (box, confidence_score) in enumerate(
            zip(boxes.xyxy.tolist(), boxes.conf.tolist())
        ):
            cls_id = (
                int(boxes.cls[index].item())
                if boxes.cls is not None and index < len(boxes.cls)
                else -1
            )
            confidence_value = round(float(confidence_score), 4)
            frame_boxes.append({
                "vehicleCategory": names.get(cls_id, str(cls_id)),
                "confidence": confidence_value,
                "frameNumber": frame_number,
                "bbox": [round(float(value), 2) for value in box],
            })
            if confidence_value < 0.35:
                low_confidence_detections.append({
                    "frameNumber": frame_number,
                    "bbox": [round(float(value), 2) for value in box],
                    "confidence": confidence_value,
                })
        for tracked in assign_tracking_ids(frame_boxes, session_key=session_key):
            tracked["timestamp"] = timestamp
            measurement = measure_speed(
                session_key,
                tracked["trackingId"],
                tracked["bbox"],
                timestamp,
                request.homography,
                request.cameraStable,
            )
            if measurement:
                speed_measurements.append(measurement)
                tracked["measuredSpeedKmh"] = measurement["speedKmh"]
            if frame is not None and tracked["confidence"] >= 0.35:
                plate = recognize_plate(frame, tracked["bbox"])
                tracked["ocr"] = plate
                tracked["vehicleCrop"] = crop_to_base64(frame, tracked["bbox"], margin=0.08)
                aggregate = aggregate_plate_reading(session_key, tracked["trackingId"], plate)
                tracked["plateAggregate"] = aggregate
                plate_aggregates.append({
                    "trackingId": tracked["trackingId"],
                    **aggregate,
                })
            detections.append(tracked)

    if writer is not None:
        writer.release()

    calibrated = request.cameraStable and request.homography is not None
    return JSONResponse(
        {
            "status": "Completed",
            "cameraId": request.cameraId,
            "sessionId": request.sessionId,
            "video": {
                "width": frame_width,
                "height": frame_height,
                "fps": fps,
                "frameCount": frame_count,
            },
            "detections": detections,
            "lowConfidenceDetections": low_confidence_detections,
            "calibrated": calibrated,
            "speedMeasurements": speed_measurements,
            "plateAggregates": plate_aggregates,
            "outputPath": str(output_path) if output_path else None,
            "limitations": [
                "Speed measurements require a valid calibration, confirmed stationary camera and sufficient tracked displacement."
                if not calibrated
                else "Speed accuracy still requires independent physical validation.",
                "Registration plates require OCR agreement and human verification.",
                "Low-confidence detections are retained only as review metadata.",
            ],
        }
    )
