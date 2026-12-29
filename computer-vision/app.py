import os
import tempfile
import base64
import json
import math
import re
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, Request, UploadFile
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


MAX_TRACK_SESSIONS = 200
UNAVAILABLE_CALIBRATION_MESSAGE = "PHYSICAL SPEED CALIBRATION UNAVAILABLE"
INDIAN_PLATE_PATTERN = re.compile(r"^[A-Z]{2}[0-9]{2}[A-Z]{1,2}[0-9]{4}$")
BH_PLATE_PATTERN = re.compile(r"^[0-9]{2}BH[0-9]{4}[A-Z]{1,2}$")


def get_track_state(session_key):
    key = str(session_key or "default")
    if key not in track_states:
        while len(track_states) >= MAX_TRACK_SESSIONS:
            oldest_key = next(iter(track_states))
            track_states.pop(oldest_key, None)
        track_states[key] = {
            "next_id": 1,
            "tracks": {},
            "track_meta": {},
            "history": {},
            "track_last_seen": {},
            "plates": {},
            "best_plates": {},
            "raw_texts": {},
            "frame_number": 0,
        }
    return track_states[key]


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
        track_state["track_meta"] = {}
        track_state["history"] = {}
        track_state["track_last_seen"] = {}
        track_state["plates"] = {}
        track_state["best_plates"] = {}
        track_state["raw_texts"] = {}
        track_state["frame_number"] = 0

    tracked = []
    track_state["frame_number"] += 1
    current_frame = track_state["frame_number"]
    active_tracks = track_state["tracks"]
    meta_map = track_state["track_meta"]

    # Build candidate pairs and match greedily from highest score to lowest.
    pairs = []
    for box_index, box_data in enumerate(boxes):
        box = box_data["bbox"]
        category = str(box_data.get("vehicleCategory") or "").lower()
        bx1, by1, bx2, by2 = [float(v) for v in box]
        bw = max(1.0, bx2 - bx1)
        bh = max(1.0, by2 - by1)
        bcx, bcy = (bx1 + bx2) / 2.0, (by1 + by2) / 2.0
        for track_id, previous_box in active_tracks.items():
            meta = meta_map.get(track_id, {})
            missed_gap = max(
                1,
                current_frame - track_state["track_last_seen"].get(track_id, current_frame),
            )
            vx = float(meta.get("vx", 0.0)) * missed_gap
            vy = float(meta.get("vy", 0.0)) * missed_gap
            px1 = previous_box[0] + vx
            py1 = previous_box[1] + vy
            px2 = previous_box[2] + vx
            py2 = previous_box[3] + vy
            prev_category = str(meta.get("category") or "").lower()
            if category and prev_category and category != prev_category:
                continue
            overlap = iou(box, [px1, py1, px2, py2])
            raw_overlap = iou(box, previous_box)
            pcx, pcy = (px1 + px2) / 2.0, (py1 + py2) / 2.0
            center_distance = float(np.hypot(bcx - pcx, bcy - pcy))
            scale_ratio = min(
                bw / max(1.0, px2 - px1),
                (px2 - px1) / bw,
                bh / max(1.0, py2 - py1),
                (py2 - py1) / bh,
            )
            max_distance = max(bw, px2 - px1, bh, py2 - py1) * (1.4 + 0.25 * min(missed_gap, 6))
            distance_match = center_distance <= max_distance and scale_ratio >= 0.42
            if overlap < 0.12 and not distance_match:
                continue
            norm_dist = center_distance / max_distance
            score = (
                0.5 * max(overlap, raw_overlap)
                + 0.3 * max(0.0, 1.0 - norm_dist)
                + 0.2 * max(0.0, scale_ratio)
            ) / (1.0 + 0.12 * (missed_gap - 1))
            if overlap < 0.15 and norm_dist > 0.85:
                score *= 0.6
            pairs.append((score, box_index, track_id))

    pairs.sort(key=lambda item: item[0], reverse=True)
    used_boxes = set()
    matched_tracks = set()
    assignment = {}
    for score, box_index, track_id in pairs:
        if box_index in used_boxes or track_id in matched_tracks:
            continue
        used_boxes.add(box_index)
        matched_tracks.add(track_id)
        assignment[box_index] = track_id

    for box_index, box_data in enumerate(boxes):
        box = [float(v) for v in box_data["bbox"]]
        category = box_data.get("vehicleCategory")
        if box_index in assignment:
            track_id = assignment[box_index]
            previous_box = active_tracks[track_id]
            previous_meta = meta_map.get(track_id, {})
            prev_gap = max(
                1,
                current_frame - track_state["track_last_seen"].get(track_id, current_frame),
            )
            prev_cx = (previous_box[0] + previous_box[2]) / 2.0
            prev_cy = (previous_box[1] + previous_box[3]) / 2.0
            new_cx = (box[0] + box[2]) / 2.0
            new_cy = (box[1] + box[3]) / 2.0
            inst_vx = (new_cx - prev_cx) / prev_gap
            inst_vy = (new_cy - prev_cy) / prev_gap
            vx = 0.65 * float(previous_meta.get("vx", inst_vx)) + 0.35 * inst_vx
            vy = 0.65 * float(previous_meta.get("vy", inst_vy)) + 0.35 * inst_vy
            meta_map[track_id] = {
                "vx": vx,
                "vy": vy,
                "category": category,
                "missed": 0,
                "hits": int(previous_meta.get("hits", 0)) + 1,
                "last_seen_frame": current_frame,
            }
        else:
            track_id = int(track_state["next_id"])
            track_state["next_id"] += 1
            meta_map[track_id] = {
                "vx": 0.0,
                "vy": 0.0,
                "category": category,
                "missed": 0,
                "hits": 1,
                "last_seen_frame": current_frame,
            }
        active_tracks[track_id] = box
        track_state["track_last_seen"][track_id] = current_frame
        tracked.append({**box_data, "trackingId": int(track_id)})

    for track_id, meta in list(meta_map.items()):
        missed = current_frame - track_state["track_last_seen"].get(track_id, current_frame)
        meta["missed"] = missed
        # Keep tracks alive for 30 sampled frames (covers short occlusions).
        if missed > 30 and track_id not in matched_tracks:
            active_tracks.pop(track_id, None)
            meta_map.pop(track_id, None)
    # Never delete plates/history on track expiry; bound history dict size.
    if len(track_state["history"]) > 600:
        stale_keys = sorted(
            track_state["history"].keys(),
            key=lambda tid: track_state["track_last_seen"].get(tid, 0),
        )[:100]
        for tid in stale_keys:
            track_state["history"].pop(tid, None)
    track_state["frame_boxes"] = {
        int(item["trackingId"]): [float(v) for v in item["bbox"]] for item in tracked
    }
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
    matrix = np.asarray(homography, dtype=np.float64)
    if matrix.shape != (3, 3) or not np.all(np.isfinite(matrix)):
        return None
    state = get_track_state(session_key)
    contact_point = (float((bbox[0] + bbox[2]) / 2.0), float(bbox[3]))
    ground_point = transform_ground_point(contact_point, matrix.tolist())
    if ground_point is None:
        return None
    ground_point = [float(ground_point[0]), float(ground_point[1])]
    if not all(math.isfinite(v) and abs(v) < 1e6 for v in ground_point):
        return None

    t_value = parse_timestamp(timestamp)
    if timestamp is None:
        return None
    history = state["history"].setdefault(int(tracking_id), [])
    bboxes = state.setdefault("history_bboxes", {}).setdefault(int(tracking_id), [])
    if history:
        last_t = history[-1][0]
        # Reject non-increasing or clearly corrupt timestamps.
        if t_value <= last_t:
            return None
        # Reject unreasonably large time jumps (track re-acquisition after gap).
        if t_value - last_t > 1.5:
            history.clear()
            bboxes.clear()
        else:
            last_box = bboxes[-1]
            overlap = iou(bbox, last_box)
            old_cx = (last_box[0] + last_box[2]) / 2.0
            old_cy = (last_box[1] + last_box[3]) / 2.0
            jump = math.hypot(contact_point[0] - old_cx, contact_point[1] - old_cy)
            scale = max(1.0, last_box[2] - last_box[0], last_box[3] - last_box[1])
            if overlap < 0.05 and jump > 1.5 * scale:
                # Teleportation / identity switch: restart window cleanly.
                history.clear()
                bboxes.clear()
            else:
                # Also guard against implausible instantaneous ground speed (>300 km/h).
                dt_last = t_value - last_t
                if dt_last > 0:
                    step_speed = math.hypot(
                        ground_point[0] - history[-1][1][0],
                        ground_point[1] - history[-1][1][1],
                    ) / dt_last * 3.6
                    if step_speed > 420:
                        history.clear()
                        bboxes.clear()

    history.append((t_value, ground_point))
    bboxes.append(list(bbox))
    window = [item for item in history if t_value - item[0] <= 3.0][-40:]
    history[:] = window
    bboxes[:] = bboxes[-len(window):] if window else []

    if len(history) < 5:
        return None
    first_time, first_point = history[0]
    last_time, last_point = history[-1]
    elapsed = last_time - first_time
    distance = float(np.hypot(last_point[0] - first_point[0], last_point[1] - first_point[1]))
    if elapsed < 0.5 or distance < 0.4:
        return None

    vx_samples = []
    vz_samples = []
    pairwise_speeds = []
    n_items = len(history)
    for i in range(n_items):
        for j in range(i + 1, n_items):
            dt = history[j][0] - history[i][0]
            if dt < 0.3:
                continue
            dx = history[j][1][0] - history[i][1][0]
            dz = history[j][1][1] - history[i][1][1]
            vx_samples.append(dx / dt)
            vz_samples.append(dz / dt)
            pairwise_speeds.append(math.hypot(dx, dz) / dt * 3.6)
    if len(pairwise_speeds) < 4:
        return None

    median_vx = float(np.median(vx_samples))
    median_vz = float(np.median(vz_samples))
    median_speed = math.hypot(median_vx, median_vz) * 3.6
    scalar_median = float(np.median(pairwise_speeds))
    reference_speed = max(median_speed, scalar_median * 0.5)
    deviations = [abs(s - median_speed) for s in pairwise_speeds]
    mad = float(np.median(deviations))
    relative_variation = mad / max(median_speed, 1e-6)
    consistent_share = sum(
        1 for s in pairwise_speeds if abs(s - median_speed) <= 0.35 * max(median_speed, 1e-6)
    ) / len(pairwise_speeds)

    if (
        median_speed <= 0.5
        or median_speed > 300
        or relative_variation > 0.35
        or consistent_share < 0.6
    ):
        return None

    # Direction must agree with overall displacement.
    dot = (last_point[0] - first_point[0]) * median_vx + (last_point[1] - first_point[1]) * median_vz
    if dot <= 0:
        return None

    confidence = min(
        0.99,
        0.45 + (min(len(history), 14) / 14.0) * 0.35 + 0.2 * max(0.0, 1.0 - relative_variation * 3),
    )
    return {
        "trackingId": int(tracking_id),
        "speedKmh": round(median_speed, 1),
        "confidence": round(confidence, 3),
        "reliable": True,
        "distanceMetres": round(distance, 3),
        "elapsedSeconds": round(elapsed, 3),
        "sampleCount": len(history),
        "windowStartTimestamp": round(first_time, 4),
        "windowEndTimestamp": round(last_time, 4),
        "measurementMethod": "Calibrated ground-plane Theil-Sen displacement",
    }


def summarize_track_speed(observations):
    items = list(observations or [])
    valid = [
        item for item in items
        if isinstance(item, dict) and item.get("speedKmh") is not None
    ]
    if not valid:
        return {
            "speedKmh": None,
            "reliable": False,
            "confidence": None,
            "speedSampleCount": 0,
            "measurementCount": 0,
            "speedIntervalSeconds": 0.0,
        }
    speeds = [float(item["speedKmh"]) for item in valid]
    median_speed = float(np.median(speeds))
    inliers = [
        item for item in valid
        if len(valid) < 5 or abs(float(item["speedKmh"]) - median_speed) <= 0.25 * median_speed
    ]
    inlier_speeds = [float(item["speedKmh"]) for item in inliers]
    final_speed = float(np.median(inlier_speeds))
    starts = [
        float(item["windowStartTimestamp"])
        for item in inliers
        if item.get("windowStartTimestamp") is not None
    ]
    ends = [
        float(item["windowEndTimestamp"])
        for item in inliers
        if item.get("windowEndTimestamp") is not None
    ]
    span = max(0.0, max(ends) - min(starts)) if starts and ends else 0.0
    if not span and len(inliers) >= 2:
        span = float(max(len(inliers) - 1, 1) * 0.1)
    avg_conf = sum(float(item.get("confidence") or 0.6) for item in inliers) / max(1, len(inliers))
    reliable = len(inliers) >= 3 and span >= 0.8
    return {
        "speedKmh": round(final_speed, 1),
        "reliable": bool(reliable),
        "confidence": round(min(0.99, avg_conf), 3),
        "speedSampleCount": len(inliers),
        "measurementCount": len(valid),
        "speedIntervalSeconds": round(span, 3),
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
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def is_valid_plate(value):
    normalized = normalize_registration(value)
    return bool(
        INDIAN_PLATE_PATTERN.fullmatch(normalized)
        or BH_PLATE_PATTERN.fullmatch(normalized)
    )


def encode_crop(crop):
    if crop is None or crop.size == 0:
        return None
    success, encoded = cv2.imencode(".jpg", crop)
    if not success:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")


def encode_frame_jpeg(frame, max_width=1280, quality=80):
    if frame is None or frame.size == 0:
        return None
    height, width = frame.shape[:2]
    if width > max_width:
        scale = max_width / float(width)
        frame = cv2.resize(
            frame,
            (int(round(width * scale)), int(round(height * scale))),
            interpolation=cv2.INTER_AREA,
        )
    success, encoded = cv2.imencode(".jpg", frame, [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)])
    if not success:
        return None
    return "data:image/jpeg;base64," + base64.b64encode(encoded.tobytes()).decode("ascii")


def improve_plate_crop(crop):
    if crop is None or crop.size == 0:
        return None
    # Mild upscaling only; aggressive sharpening degrades neural OCR recognition.
    width = max(1, crop.shape[1])
    target_width = 300.0 if width < 300 else min(float(width), 480.0)
    scale = target_width / width
    return cv2.resize(
        crop,
        (int(round(width * scale)), max(1, int(round(crop.shape[0] * scale)))),
        interpolation=cv2.INTER_CUBIC,
    )


def _bbox_iou(a, b):
    return iou(a, b)


def detect_plate_candidates(frame, bbox, margin=0.04):
    height, width = frame.shape[:2]
    x1 = max(0, int(bbox[0] - (bbox[2] - bbox[0]) * margin))
    y1 = max(0, int(bbox[1] - (bbox[3] - bbox[1]) * margin))
    x2 = min(width, int(bbox[2] + (bbox[2] - bbox[0]) * margin))
    y2 = min(height, int(bbox[3] + (bbox[3] - bbox[1]) * margin))
    if x2 - x1 < 20 or y2 - y1 < 20:
        return []
    vehicle_crop = frame[y1:y2, x1:x2]
    crop_height, crop_width = vehicle_crop.shape[:2]

    # Primary search band on lower/middle rear of vehicle; full crop fallback.
    band_top = int(crop_height * 0.35)
    band_bottom = max(band_top + 1, int(crop_height * 0.92))
    regions = [(band_top, vehicle_crop[band_top:band_bottom])]
    regions.append((0, vehicle_crop))

    found = []
    close_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (13, 3))
    for region_index, (offset_y, region) in enumerate(regions):
        if region.size == 0 or region.shape[0] < 12 or region.shape[1] < 30:
            continue
        gray = cv2.cvtColor(region, cv2.COLOR_BGR2GRAY)
        blurred = cv2.GaussianBlur(gray, (3, 3), 0)

        sobel_x = np.abs(cv2.Sobel(blurred, cv2.CV_32F, 1, 0, ksize=3))
        sobel_norm = cv2.normalize(sobel_x, None, 0, 255, cv2.NORM_MINMAX).astype(np.uint8)
        _, sobel_th = cv2.threshold(sobel_norm, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
        sobel_close = cv2.morphologyEx(sobel_th, cv2.MORPH_CLOSE, close_kernel, iterations=1)

        adaptive = cv2.adaptiveThreshold(
            blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C, cv2.THRESH_BINARY_INV, 25, 8
        )
        adaptive_close = cv2.morphologyEx(adaptive, cv2.MORPH_CLOSE, close_kernel, iterations=1)

        hsv = cv2.cvtColor(region, cv2.COLOR_BGR2HSV)
        yellow = cv2.inRange(hsv, np.array([15, 80, 80]), np.array([38, 255, 255]))
        yellow_close = cv2.morphologyEx(yellow, cv2.MORPH_CLOSE, close_kernel, iterations=1)

        masks = [
            (sobel_close, 0.0),
            (adaptive_close, 0.0),
            (yellow_close, 0.12),
        ]
        region_area = float(region.shape[0] * region.shape[1])
        region_gray = gray
        for mask, mask_bonus in masks:
            contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            for contour in contours:
                x, y, w, h = cv2.boundingRect(contour)
                area = float(w * h)
                aspect = w / max(h, 1)
                if w < 30 or h < 10 or not (1.7 <= aspect <= 6.0):
                    continue
                area_ratio = area / max(1.0, region_area)
                if area_ratio < 0.008 or area_ratio > 0.85:
                    continue
                pad_x = max(2, int(round(w * 0.08)))
                pad_y = max(1, int(round(h * 0.14)))
                ax1 = max(x1, x1 + x - pad_x)
                ay1 = max(y1, y1 + offset_y + y - pad_y)
                ax2 = min(x2, x1 + x + w + pad_x)
                ay2 = min(y2, y1 + offset_y + y + h + pad_y)
                w = ax2 - ax1
                h = ay2 - ay1
                if w < 24 or h < 8:
                    continue
                aspect = w / max(h, 1)
                crop = frame[max(0, ay1):min(height, ay2), max(0, ax1):min(width, ax2)]
                if crop.size == 0:
                    continue

                abs_box = [ax1, ay1, ax2, ay2]
                cx_rel = ((ax1 - x1) + w / 2.0) / max(1.0, crop_width)
                cy_rel = ((ay1 - y1) + h / 2.0) / max(1.0, crop_height)
                if cy_rel < 0.3 or cy_rel > 0.98:
                    continue
                aspect_score = max(0.0, 1.0 - abs(aspect - 3.4) / 2.4)
                pos_score = max(0.0, 1.0 - abs(cy_rel - 0.70) / 0.34)
                center_score = max(0.0, 1.0 - abs(cx_rel - 0.5) / 0.5)
                gx1, gy1 = ax1 - x1, ay1 - y1 - offset_y
                sub_gray = region_gray[max(0, gy1):max(0, gy1) + h, max(0, gx1):max(0, gx1) + w]
                edges = cv2.Canny(sub_gray, 60, 160)
                edge_density = float(np.count_nonzero(edges)) / max(1.0, area)
                density_score = min(1.0, edge_density / 0.25) if edge_density > 0.02 else 0.1
                yellow_pixels = yellow[y:y + h, x:x + w]
                yellow_ratio = float(np.count_nonzero(yellow_pixels)) / max(1.0, area)
                yellow_bonus = 0.18 if yellow_ratio > 0.35 else 0.0
                score = (
                    0.28 * aspect_score
                    + 0.24 * pos_score
                    + 0.14 * center_score
                    + 0.16 * density_score
                    + yellow_bonus
                    + mask_bonus
                    - (0.12 if region_index > 0 else 0.0)
                )
                found.append({
                    "bbox": abs_box,
                    "crop": crop,
                    "score": round(float(score), 4),
                })

    found.sort(key=lambda item: item["score"], reverse=True)
    kept = []
    for item in found:
        if any(_bbox_iou(item["bbox"], other["bbox"]) > 0.45 for other in kept):
            continue
        kept.append(item)
        if len(kept) >= 4:
            break
    return kept


def load_ocr_backend():
    global ocr_model, ocr_backend_name
    if ocr_model is not None:
        return ocr_model, ocr_backend_name
    errors = []

    # Primary: RapidOCR (PP-OCR ONNX runtime, no PaddlePaddle dependency).
    try:
        from rapidocr import RapidOCR

        engine = RapidOCR()
        ocr_model = engine
        ocr_backend_name = "RapidOCR"
        return ocr_model, ocr_backend_name
    except Exception as exc:
        errors.append(f"RapidOCR: {exc}")

    # Fallback 1: PaddleOCR (2.x or 3.x API).
    try:
        from paddleocr import PaddleOCR

        try:
            engine = PaddleOCR(use_angle_cls=True, lang="en", show_log=False)
        except TypeError:
            engine = PaddleOCR(use_textline_orientation=True, lang="en")
        except Exception:
            engine = PaddleOCR(use_doc_orientation_classify=False, use_doc_unwarping=False, use_textline_orientation=True, lang="en")
        ocr_model = engine
        ocr_backend_name = "PaddleOCR"
        return ocr_model, ocr_backend_name
    except Exception as exc:
        errors.append(f"PaddleOCR: {exc}")

    # Fallback 2: EasyOCR.
    try:
        import easyocr

        ocr_model = easyocr.Reader(["en"], gpu=False)
        ocr_backend_name = "EasyOCR"
        return ocr_model, ocr_backend_name
    except Exception as exc:
        errors.append(f"EasyOCR: {exc}")
    return None, "; ".join(errors)


def warm_up_ocr():
    engine, backend_name = load_ocr_backend()
    if engine is None:
        return False
    try:
        dummy = np.full((48, 240, 3), 235, dtype=np.uint8)
        cv2.putText(dummy, "MH12AB1234", (6, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (20, 20, 20), 2, cv2.LINE_AA)
        if backend_name == "RapidOCR":
            engine(dummy)
        elif backend_name == "PaddleOCR":
            if hasattr(engine, "predict"):
                try:
                    engine.ocr(dummy, cls=True)
                except Exception:
                    engine.predict(dummy)
            else:
                engine.ocr(dummy, cls=True)
        else:
            engine.readtext(dummy, detail=1)
        return True
    except Exception:
        return False


def ocr_status():
    engine, detail = load_ocr_backend()
    return {
        "status": "AVAILABLE" if engine is not None else "NOT CONFIGURED",
        "engine": ocr_backend_name if engine is not None else None,
        "supportedFormats": ["INDIAN", "BH"],
        "reason": None if engine is not None else detail,
        "policy": "No plate characters are guessed or silently corrected; multi-frame consensus required.",
    }


def _parse_paddle_result(result):
    items = []
    if not result:
        return items
    # PaddleOCR 3.x predict() returns OCRResult objects or dicts with rec_texts/rec_scores.
    if isinstance(result, list) and result and isinstance(result[0], dict):
        for entry in result:
            texts = entry.get("rec_texts") or []
            scores = entry.get("rec_scores") or []
            for text, score in zip(texts, scores):
                items.append((str(text), float(score)))
        return items
    first = result[0] if isinstance(result, list) else result
    if hasattr(first, "json") or hasattr(first, "get"):
        try:
            data = first.json if hasattr(first, "json") and not callable(first.json) else (
                first.json() if callable(getattr(first, "json", None)) else first
            )
            if isinstance(data, dict) and "res" in data and isinstance(data["res"], dict):
                data = data["res"]
            if isinstance(data, dict) and data.get("rec_texts"):
                for text, score in zip(data["rec_texts"], data.get("rec_scores") or [1.0] * len(data["rec_texts"])):
                    items.append((str(text), float(score)))
                return items
        except Exception:
            pass
    if isinstance(first, dict) and first.get("rec_texts"):
        for text, score in zip(first["rec_texts"], first.get("rec_scores") or [1.0] * len(first["rec_texts"])):
            items.append((str(text), float(score)))
        return items
    # PaddleOCR 2.x: [ [ [box, (text, score)], ... ] ] or [ [box, (text, score)], ... ]
    for line in result or []:
        if not isinstance(line, (list, tuple)):
            continue
        if len(line) == 2 and isinstance(line[1], (list, tuple)) and len(line[1]) >= 2 and isinstance(line[1][0], str):
            items.append((str(line[1][0]), float(line[1][1])))
        elif isinstance(line, list) and line and isinstance(line[0], (list, tuple)):
            for item in line:
                if isinstance(item, (list, tuple)) and len(item) >= 2 and isinstance(item[1], (list, tuple)):
                    items.append((str(item[1][0]), float(item[1][1])))
    return items


def extract_ocr_text(engine, backend_name, crop):
    if crop is None or crop.size == 0:
        return []
    raw_items = []  # (text, score, box_or_None)

    if backend_name == "RapidOCR":
        out = engine(crop)
        txts = list(getattr(out, "txts", None) or ())
        scores = list(getattr(out, "scores", None) or ())
        boxes = getattr(out, "boxes", None)
        if boxes is None:
            boxes = getattr(out, "box", None)
        box_list = []
        if boxes is not None and len(boxes) == len(txts):
            box_list = list(boxes)
        for idx, text in enumerate(txts):
            score = float(scores[idx]) if idx < len(scores) else 0.0
            box = box_list[idx] if idx < len(box_list) else None
            raw_items.append((str(text), score, box))

        # Join adjacent OCR fragments on the same line without inventing characters.
        if box_list:
            geo = []
            for idx, box in enumerate(box_list):
                arr = np.asarray(box, dtype=np.float64)
                xs, ys = arr[:, 0], arr[:, 1]
                geo.append({
                    "text": raw_items[idx][0],
                    "score": raw_items[idx][1],
                    "x1": float(xs.min()),
                    "y1": float(ys.min()),
                    "x2": float(xs.max()),
                    "y2": float(ys.max()),
                    "cy": float(ys.mean()),
                    "h": float(max(1.0, ys.max() - ys.min())),
                })
            geo.sort(key=lambda g: g["cy"])
            lines = []
            for item in geo:
                placed = False
                for line in lines:
                    if abs(item["cy"] - line["cy_mean"]) <= max(6.0, 0.7 * line["h_mean"]):
                        line["items"].append(item)
                        n = len(line["items"])
                        line["cy_mean"] = (line["cy_mean"] * (n - 1) + item["cy"]) / n
                        line["h_mean"] = (line["h_mean"] * (n - 1) + item["h"]) / n
                        placed = True
                        break
                if not placed:
                    lines.append({"cy_mean": item["cy"], "h_mean": item["h"], "items": [item]})
            for line in lines:
                if len(line["items"]) < 2:
                    continue
                parts = sorted(line["items"], key=lambda g: g["x1"])
                joined = "".join(p["text"] for p in parts)
                weights = [max(1, len(normalize_registration(p["text"]))) for p in parts]
                total_w = sum(weights)
                mean_score = sum(p["score"] * w for p, w in zip(parts, weights)) / total_w
                raw_items.append((joined, mean_score, None))

        # Fallback to recognizer-only on tight crops when detection missed text.
        valid_so_far = any(is_valid_plate(item[0]) for item in raw_items)
        if not valid_so_far and crop.shape[1] / max(1.0, crop.shape[0]) >= 1.8:
            try:
                rec_out = engine(crop, use_det=False, use_cls=True, use_rec=True)
                r_txts = list(getattr(rec_out, "txts", None) or ())
                r_scores = list(getattr(rec_out, "scores", None) or ())
                for idx, text in enumerate(r_txts):
                    score = float(r_scores[idx]) if idx < len(r_scores) else 0.0
                    raw_items.append((str(text), score, None))
                if len(r_txts) > 1:
                    joined = "".join(str(t) for t in r_txts)
                    raw_items.append((joined, sum(float(s) for s in r_scores) / len(r_scores), None))
            except Exception:
                pass

    elif backend_name == "PaddleOCR":
        try:
            result = engine.ocr(crop, cls=True)
        except Exception:
            if hasattr(engine, "predict"):
                result = engine.predict(crop)
            else:
                result = []
        for text, score in _parse_paddle_result(result):
            raw_items.append((text, score, None))

    elif backend_name == "EasyOCR":
        for entry in engine.readtext(crop, detail=1):
            if isinstance(entry, (list, tuple)) and len(entry) >= 3:
                raw_items.append((str(entry[1]), float(entry[2]), None))
            elif isinstance(entry, (list, tuple)) and len(entry) == 2:
                raw_items.append((str(entry[0]), float(entry[1]), None))

    else:
        return []

    results = []
    seen = set()
    for text, confidence, _box in raw_items:
        cleaned = str(text).strip()
        if not cleaned:
            continue
        key = (cleaned, round(float(confidence), 3))
        if key in seen:
            continue
        seen.add(key)
        normalized = normalize_registration(cleaned)
        results.append({
            "text": cleaned,
            "normalized": normalized,
            "confidence": round(max(0.0, min(1.0, float(confidence))), 4),
            "valid": is_valid_plate(normalized),
        })
    results.sort(key=lambda item: (item["valid"], item["confidence"]), reverse=True)
    return results


def recognize_plate(frame, bbox):
    candidates = detect_plate_candidates(frame, bbox)
    if not candidates:
        return {
            "status": "NO PLATE FOUND",
            "registrationNumber": None,
            "rawText": None,
            "confidence": None,
            "plateCrop": None,
            "plateBbox": None,
            "engine": None,
            "candidates": [],
        }

    engine, backend_name = load_ocr_backend()
    best_crop_encoded = encode_crop(improve_plate_crop(candidates[0]["crop"]))
    if engine is None:
        return {
            "status": "UNREADABLE",
            "reason": "No OCR engine is available.",
            "registrationNumber": None,
            "rawText": None,
            "confidence": None,
            "plateCrop": best_crop_encoded,
            "plateBbox": candidates[0]["bbox"],
            "engine": None,
            "candidates": [],
        }

    valid_candidates = []
    raw_texts = []
    best = None
    best_fallback_crop = None
    for candidate in candidates:
        improved = improve_plate_crop(candidate["crop"])
        try:
            matches = extract_ocr_text(engine, backend_name, improved)
        except Exception:
            matches = []
        for item in matches:
            if item.get("text"):
                raw_texts.append((item["text"], float(item["confidence"])))
            if not item.get("valid"):
                continue
            score = item["confidence"] * (0.92 + min(0.08, candidate["score"] * 0.08))
            entry = {
                "text": item["text"],
                "normalized": item["normalized"],
                "confidence": item["confidence"],
                "score": round(score, 4),
            }
            valid_candidates.append(entry)
            encoded = None
            if best is None or score > best["score"]:
                encoded = encode_crop(improved)
                best = {
                    "registrationNumber": item["normalized"],
                    "confidence": item["confidence"],
                    "rawText": item["text"],
                    "score": score,
                    "plateCrop": encoded,
                    "plateBbox": candidate["bbox"],
                }
            if best_fallback_crop is None:
                best_fallback_crop = encoded or encode_crop(improved)

    raw_texts.sort(key=lambda pair: pair[1], reverse=True)
    best_raw_text = raw_texts[0][0] if raw_texts else None

    if best is None:
        return {
            "status": "UNREADABLE",
            "reason": "OCR did not produce a valid Indian registration format.",
            "registrationNumber": None,
            "rawText": best_raw_text,
            "confidence": None,
            "plateCrop": best_crop_encoded or best_fallback_crop,
            "plateBbox": candidates[0]["bbox"],
            "engine": backend_name,
            "candidates": [],
        }
    return {
        "status": "READ",
        "registrationNumber": best["registrationNumber"],
        "rawText": best_raw_text or best["rawText"],
        "confidence": best["confidence"],
        "plateCrop": best["plateCrop"],
        "plateBbox": best["plateBbox"],
        "engine": backend_name,
        "candidates": valid_candidates,
    }


def aggregate_plate_reading(session_key, tracking_id, reading):
    state = get_track_state(session_key)
    tid = int(tracking_id)
    readings = state.setdefault("plates", {}).setdefault(tid, [])
    best_plates = state.setdefault("best_plates", {})
    raw_texts = state.setdefault("raw_texts", {})

    if reading is not None:
        raw_text = reading.get("rawText")
        if raw_text:
            raw_texts[tid] = str(raw_text)
        reg = reading.get("registrationNumber")
        if reading.get("status") == "READ" and reg and is_valid_plate(reg) and len(readings) < 30:
            conf = float(reading.get("confidence") or 0.0)
            readings.append({
                "registrationNumber": normalize_registration(reg),
                "confidence": conf,
            })
            previous_best = best_plates.get(tid)
            if (
                previous_best is None
                or conf > previous_best.get("confidence", 0.0)
                or previous_best.get("registrationNumber") != normalize_registration(reg)
            ):
                if previous_best is None or conf >= previous_best.get("confidence", 0.0) * 0.85:
                    best_plates[tid] = {
                        "registrationNumber": normalize_registration(reg),
                        "confidence": conf,
                        "plateCrop": reading.get("plateCrop"),
                        "plateBbox": reading.get("plateBbox"),
                        "engine": reading.get("engine"),
                    }
            elif previous_best.get("registrationNumber") == normalize_registration(reg):
                if conf >= previous_best.get("confidence", 0.0):
                    previous_best["confidence"] = conf
                    if reading.get("plateCrop"):
                        previous_best["plateCrop"] = reading.get("plateCrop")
                    if reading.get("plateBbox"):
                        previous_best["plateBbox"] = reading.get("plateBbox")

    best_entry = best_plates.get(tid)
    if not readings:
        return {
            "status": "UNREADABLE",
            "registrationNumber": None,
            "confidence": None,
            "sampleCount": 0,
            "rawText": raw_texts.get(tid),
            "plateCrop": reading.get("plateCrop") if reading else None,
            "plateBbox": reading.get("plateBbox") if reading else None,
            "engine": reading.get("engine") if reading else None,
            "reason": "No format-valid plate reading was available.",
        }

    scores = {}
    for item in readings:
        entry = scores.setdefault(item["registrationNumber"], {"count": 0, "confidence": 0.0})
        entry["count"] += 1
        entry["confidence"] += item["confidence"]
    registration, stats = max(
        scores.items(),
        key=lambda pair: (pair[1]["count"], pair[1]["confidence"] / pair[1]["count"]),
    )
    average_confidence = stats["confidence"] / stats["count"]
    share = stats["count"] / len(readings)
    verified = stats["count"] >= 2 and share >= 0.6 and average_confidence >= 0.75
    crop_for_winner = (
        best_entry.get("plateCrop")
        if best_entry and best_entry.get("registrationNumber") == registration
        else None
    )
    if crop_for_winner is None and reading:
        crop_for_winner = reading.get("plateCrop")
    plate_bbox = (
        best_entry.get("plateBbox")
        if best_entry and best_entry.get("registrationNumber") == registration
        else (reading.get("plateBbox") if reading else None)
    )
    engine_name = (
        best_entry.get("engine")
        if best_entry and best_entry.get("engine")
        else (reading.get("engine") if reading else None)
    )
    return {
        "status": "VERIFIED" if verified else "NEEDS REVIEW",
        "registrationNumber": registration,
        "confidence": round(average_confidence, 3),
        "averageConfidence": round(average_confidence, 3),
        "sampleCount": len(readings),
        "agreement": round(share, 3),
        "rawText": raw_texts.get(tid) or registration,
        "plateCrop": crop_for_winner,
        "plateBbox": plate_bbox,
        "engine": engine_name,
        "reason": (
            None
            if verified
            else "Plate readings did not reach multi-frame consensus (need >=2 agreeing reads, >=60% share, >=0.75 mean confidence)."
        ),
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
    autoCalibrate: bool = False
    referenceDistanceMetres: Optional[float] = None
    referencePoints: Optional[list] = None
    validatedHomography: Optional[list] = None
    hfovDeg: Optional[float] = None


class AutoCalibrateRequest(BaseModel):
    image: Optional[str] = None
    videoPath: Optional[str] = None
    referenceDistanceMetres: Optional[float] = None
    referencePoints: Optional[list] = None
    validatedHomography: Optional[list] = None
    hfovDeg: Optional[float] = None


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
    try:
        warm_up_ocr()
    except Exception as exc:
        app.state.ocr_warmup_error = str(exc)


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


def default_hfov_deg(hfov_deg=None):
    if hfov_deg is not None:
        value = float(hfov_deg)
        if math.isfinite(value) and 5.0 <= value <= 160.0:
            return value
    env_value = os.getenv("LANELENS_CAMERA_HFOV_DEG")
    if env_value:
        try:
            value = float(env_value)
            if math.isfinite(value) and 5.0 <= value <= 160.0:
                return value
        except ValueError:
            pass
    return 60.0


def estimate_road_perspective(frame):
    height, width = frame.shape[:2]
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    blurred = cv2.GaussianBlur(gray, (5, 5), 0)
    edges = cv2.Canny(blurred, 50, 150)
    mask = np.zeros_like(edges)
    cv2.rectangle(mask, (0, int(height * 0.42)), (width, int(height * 0.99)), 255, thickness=-1)
    edges = cv2.bitwise_and(edges, mask)

    raw = cv2.HoughLinesP(
        edges,
        1,
        np.pi / 180.0,
        threshold=max(25, int(width * 0.06)),
        minLineLength=max(30, int(width * 0.09)),
        maxLineGap=max(10, int(width * 0.03)),
    )
    segments = []
    seen_lines = []
    if raw is not None:
        for line in np.asarray(raw).reshape(-1, 4):
            x1, y1, x2, y2 = [float(v) for v in line]
            length = math.hypot(x2 - x1, y2 - y1)
            if length < width * 0.07:
                continue
            dx = x2 - x1
            dy = y2 - y1
            if abs(dx) < 1e-3:
                continue
            slope = dy / dx
            angle = abs(math.degrees(math.atan2(dy, dx))) % 180.0
            if angle > 90.0:
                angle = 180.0 - angle
            if not (4.0 <= angle <= 82.0) or abs(slope) < 0.08:
                continue
            # Deduplicate nearly identical segments.
            mid_x, mid_y = (x1 + x2) / 2.0, (y1 + y2) / 2.0
            duplicate = False
            for sx1, sy1, sx2, sy2 in seen_lines:
                s_slope = (sy2 - sy1) / max(1e-6, (sx2 - sx1))
                if abs(slope - s_slope) / max(abs(slope), 0.1) < 0.12 and abs(mid_y - sy1) < 0.08 * height and abs(mid_x - (sx1 + sx2) / 2) < 0.06 * width:
                    duplicate = True
                    break
            if duplicate:
                continue
            seen_lines.append((x1, y1, x2, y2))
            norm = math.hypot(x1 - x2, y2 - y1)
            a = (y1 - y2) / max(norm, 1e-6)
            b = (x2 - x1) / max(norm, 1e-6)
            c = (x1 * y2 - x2 * y1) / max(norm, 1e-6)
            segments.append({
                "x1": x1, "y1": y1, "x2": x2, "y2": y2,
                "top_y": min(y1, y2),
                "length": length,
                "slope": slope,
                "line": (a, b, c),
            })

    candidates = []
    for i, left in enumerate(segments):
        if left["slope"] >= -0.08:
            continue
        for right in segments:
            if right["slope"] <= 0.08:
                continue
            a1, b1, c1 = left["line"]
            a2, b2, c2 = right["line"]
            denom = a1 * b2 - a2 * b1
            if abs(denom) < 1e-6:
                continue
            ix = (b1 * c2 - b2 * c1) / denom
            iy = (c1 * a2 - c2 * a1) / denom
            if not (-0.25 * width <= ix <= 1.25 * width and -0.3 * height <= iy <= 0.62 * height):
                continue
            if iy >= min(left["top_y"], right["top_y"]) + 0.05 * height:
                continue
            candidates.append((ix, iy))

    def score_vp(vx, vy, return_details=False):
        total_weight = 0.0
        inliers = []
        support_lines = []
        for seg in segments:
            a, b, c = seg["line"]
            dist = abs(a * vx + b * vy + c)
            if dist < 0.03 * width and vy < seg["top_y"] + 0.04 * (seg["y2"] - seg["y1"]):
                w = seg["length"] * math.exp(-dist / max(3.0, 0.012 * width))
                total_weight += w
                if dist < 0.022 * width:
                    inliers.append(w)
                    support_lines.append(seg)
        if return_details:
            return total_weight, inliers, support_lines
        return total_weight

    if candidates:
        best_cand = max(candidates, key=lambda pt: score_vp(pt[0], pt[1]))
        _, inlier_weights, support_lines = score_vp(best_cand[0], best_cand[1], return_details=True)
        if len(support_lines) >= 2 and inlier_weights:
            A_rows = []
            rhs = []
            for seg, w in zip(support_lines, inlier_weights):
                a, b, c = seg["line"]
                sw = math.sqrt(max(w, 1e-6))
                A_rows.append([sw * a, sw * b])
                rhs.append(-sw * c)
            try:
                sol, *_ = np.linalg.lstsq(np.asarray(A_rows), np.asarray(rhs), rcond=None)
                vx, vy = float(sol[0]), float(sol[1])
                if not (-0.3 * width <= vx <= 1.3 * width and -0.4 * height <= vy <= 0.65 * height):
                    vx, vy = float(best_cand[0]), float(best_cand[1])
            except Exception:
                vx, vy = float(best_cand[0]), float(best_cand[1])
        else:
            vx, vy = float(best_cand[0]), float(best_cand[1])
        _, _, support_lines = score_vp(vx, vy, return_details=True)
        support_count = len(support_lines)
        support_len = sum(seg["length"] for seg in support_lines)
        if support_count >= 2:
            lane_confidence = min(
                0.96,
                0.42 + 0.1 * min(support_count, 6) + 0.22 * min(1.0, support_len / max(width * 1.2, 1)),
            )
            fallback_used = False
        else:
            lane_confidence = 0.18
            fallback_used = True
    else:
        vx, vy = width * 0.5, height * 0.34
        support_lines = []
        support_count = 0
        lane_confidence = 0.1
        fallback_used = True

    vy = min(max(vy, -0.35 * height), 0.62 * height)

    def x_at_y(seg, y_target):
        dx_dy = (seg["x2"] - seg["x1"]) / max(1e-6, (seg["y2"] - seg["y1"]))
        return seg["x1"] + (y_target - seg["y1"]) * dx_dy

    left_candidates = [s for s in support_lines if s["slope"] < -0.08] or [s for s in segments if s["slope"] < -0.08]
    right_candidates = [s for s in support_lines if s["slope"] > 0.08] or [s for s in segments if s["slope"] > 0.08]
    left_candidates.sort(key=lambda s: s["length"], reverse=True)
    right_candidates.sort(key=lambda s: s["length"], reverse=True)

    y_near = height * 0.88
    y_far = max(vy + 0.12 * height, min(height * 0.6, vy + 0.18 * height))
    if left_candidates:
        x_left_near = min(max(0.0, x_at_y(left_candidates[0], y_near)), width)
        x_left_far = min(max(0.0, x_at_y(left_candidates[0], y_far)), width)
    else:
        x_left_near, x_left_far = width * 0.2, vx - width * 0.05
    if right_candidates:
        x_right_near = min(max(0.0, x_at_y(right_candidates[0], y_near)), width)
        x_right_far = min(max(0.0, x_at_y(right_candidates[0], y_far)), width)
    else:
        x_right_near, x_right_far = width * 0.8, vx + width * 0.05
    if x_right_near - x_left_near < width * 0.12:
        x_left_near, x_right_near = vx - width * 0.18, vx + width * 0.18
    if x_right_far - x_left_far < width * 0.04:
        x_left_far, x_right_far = vx - width * 0.03, vx + width * 0.03

    reference_quad = [
        [round(float(x_left_far), 1), round(float(y_far), 1)],
        [round(float(x_right_far), 1), round(float(y_far), 1)],
        [round(float(x_right_near), 1), round(float(y_near), 1)],
        [round(float(x_left_near), 1), round(float(y_near), 1)],
    ]
    top_lines = sorted(segments, key=lambda s: s["length"], reverse=True)[:16]
    reference_lines = [
        [round(seg["x1"], 1), round(seg["y1"], 1), round(seg["x2"], 1), round(seg["y2"], 1)]
        for seg in top_lines
    ]
    return {
        "vanishingPoint": [round(float(vx), 1), round(float(vy), 1)],
        "horizonY": round(float(vy), 2),
        "laneConfidence": round(float(lane_confidence), 3),
        "referenceQuad": reference_quad,
        "referenceLines": reference_lines,
        "lineCount": len(segments),
        "supportingLineCount": support_count,
        "fallbackVanishingPoint": fallback_used,
    }


def _compute_height_homography(vp_x, vp_y, width, height, hfov_deg):
    hfov_rad = math.radians(float(hfov_deg))
    f = (width / 2.0) / math.tan(hfov_rad / 2.0)
    K = np.array([
        [f, 0.0, width / 2.0],
        [0.0, f, height / 2.0],
        [0.0, 0.0, 1.0],
    ], dtype=np.float64)
    K_inv = np.linalg.inv(K)
    l = np.array([0.0, 1.0, -float(vp_y)], dtype=np.float64)
    n = K.T @ l
    n = n / np.linalg.norm(n)
    if n[1] < 0:
        n = -n

    def ground_point(px, py):
        d = K_inv @ np.array([float(px), float(py), 1.0], dtype=np.float64)
        denom = float(n @ d)
        if abs(denom) < 1e-9:
            return None
        return d / denom

    p_near = ground_point(vp_x, min(height * 0.92, float(vp_y) + 0.42 * height))
    p_far_y = min(float(vp_y) + 0.05 * height, height * 0.9)
    p_far = ground_point(vp_x, p_far_y)
    if p_near is None or p_far is None:
        return None, None
    vec = p_far - p_near
    if np.linalg.norm(vec) < 1e-9:
        return None, None
    e2 = vec / np.linalg.norm(vec)
    e2 = e2 - (e2 @ n) * n
    e2 = e2 / np.linalg.norm(e2)
    e1 = np.cross(n, e2)
    e1 = e1 / np.linalg.norm(e1)
    # Orient e1 toward image right (+u).
    g_left = ground_point(width * 0.3, height * 0.8)
    g_right = ground_point(width * 0.7, height * 0.8)
    if g_left is not None and g_right is not None and float((g_right - g_left) @ e1) < 0:
        e1 = -e1

    M = np.column_stack([e1, e2, n])
    G = K @ M
    H_height = np.linalg.inv(G)
    return H_height, n


def _parse_reference_points(points):
    if points is None:
        return None
    if isinstance(points, str):
        try:
            points = json.loads(points)
        except Exception:
            return None
    if not isinstance(points, (list, tuple)) or len(points) < 2:
        return None
    parsed = []
    for item in points[:2]:
        if not isinstance(item, (list, tuple)) or len(item) < 2:
            return None
        try:
            x, y = float(item[0]), float(item[1])
        except Exception:
            return None
        if not (math.isfinite(x) and math.isfinite(y)):
            return None
        parsed.append([x, y])
    return parsed


def auto_calibrate_scene(
    frame,
    reference_distance_metres=None,
    reference_points=None,
    validated_homography=None,
    hfov_deg=None,
    include_preview=True,
):
    height, width = frame.shape[:2]
    hfov = default_hfov_deg(hfov_deg)
    perspective = estimate_road_perspective(frame)
    vx, vy = perspective["vanishingPoint"]
    H_height, normal = _compute_height_homography(vx, vy, width, height, hfov)
    if H_height is None:
        # Safe fallback horizon if geometry was degenerate.
        vy = height * 0.34
        vx = width * 0.5
        H_height, normal = _compute_height_homography(vx, vy, width, height, hfov)
        perspective["horizonY"] = round(vy, 2)
        perspective["vanishingPoint"] = [round(vx, 1), round(vy, 1)]

    reasons = []
    if perspective["fallbackVanishingPoint"]:
        reasons.append("Lane/vanishing-point detection had few lane markings; vanishing point is approximate.")

    physical_scale = False
    method = "perspective-only-unscaled"
    metric_homography = None
    scale_value = None
    confidence = perspective["laneConfidence"]
    parsed_ref_points = _parse_reference_points(reference_points)

    # CASE 1: previously validated metric homography.
    if validated_homography is not None:
        try:
            vh = np.asarray(validated_homography, dtype=np.float64)
            if vh.shape == (3, 3) and np.all(np.isfinite(vh)) and abs(np.linalg.det(vh)) > 1e-12:
                metric_homography = vh.tolist()
                physical_scale = True
                method = "validated-db-homography"
                confidence = max(confidence, 0.9)
                reasons.append("Using previously validated camera calibration homography.")
            else:
                reasons.append("Supplied validated homography was invalid; ignored.")
        except Exception:
            reasons.append("Supplied validated homography could not be parsed.")

    # CASE 3: user measured reference distance between two marked road points.
    if not physical_scale:
        if reference_distance_metres is not None:
            try:
                ref_d = float(reference_distance_metres)
            except Exception:
                ref_d = None
            if ref_d is None or not math.isfinite(ref_d) or ref_d <= 0 or ref_d > 1000:
                reasons.append("Reference distance must be between 0 and 1000 metres.")
                ref_d = None
            if ref_d is not None and parsed_ref_points is None:
                reasons.append(
                    "A measured reference distance needs two reference points on the road; metric scale was not assumed."
                )
            if ref_d is not None and parsed_ref_points is not None and H_height is not None and normal is not None:
                (u1, v1), (u2, v2) = parsed_ref_points
                on_screen = all(0 <= u <= width and 0 <= v <= height for u, v in parsed_ref_points)
                below_horizon = all(v > vy + max(8.0, 0.04 * height) for _, v in parsed_ref_points)
                px_sep = math.hypot(u2 - u1, v2 - v1)
                if not on_screen:
                    reasons.append("Reference points must lie inside the video frame.")
                elif not below_horizon:
                    reasons.append("Reference points must be below the horizon on the road surface.")
                elif px_sep < 8.0:
                    reasons.append("Reference points are too close together in pixels to measure reliably.")
                else:
                    g1 = H_height @ np.array([u1, v1, 1.0], dtype=np.float64)
                    g2 = H_height @ np.array([u2, v2, 1.0], dtype=np.float64)
                    q1 = (g1[0] / g1[2], g1[1] / g1[2])
                    q2 = (g2[0] / g2[2], g2[1] / g2[2])
                    d_height = math.hypot(q1[0] - q2[0], q1[1] - q2[1])
                    # Rays must intersect ground in front of camera (positive depth below horizon).
                    f_est = (width / 2.0) / math.tan(math.radians(hfov) / 2.0)
                    k_inv_d1 = np.array([(u1 - width / 2) / f_est, (v1 - height / 2) / f_est, 1.0])
                    k_inv_d2 = np.array([(u2 - width / 2) / f_est, (v2 - height / 2) / f_est, 1.0])
                    depth_ok = float(normal @ k_inv_d1) > 1e-4 and float(normal @ k_inv_d2) > 1e-4
                    if not depth_ok or d_height < 0.02:
                        reasons.append("Reference points do not produce a stable ground-plane baseline.")
                    else:
                        scale_value = ref_d / d_height
                        if math.isfinite(scale_value) and scale_value > 0:
                            metric_homography = (np.diag([scale_value, scale_value, 1.0]) @ H_height).tolist()
                            physical_scale = True
                            method = "reference-distance-single-view-homography"
                            confidence = min(0.98, 0.5 + 0.5 * perspective["laneConfidence"])
                            reasons.append(
                                f"Physical scale established from measured reference distance of {ref_d:.2f} m (camera hfov assumed {hfov:.1f} deg)."
                            )
                        else:
                            reasons.append("Metric scale could not be computed from the supplied reference.")

    if not physical_scale:
        status = UNAVAILABLE_CALIBRATION_MESSAGE
        message = UNAVAILABLE_CALIBRATION_MESSAGE
        reasons.append(
            "Single-view perspective geometry alone has no absolute metre scale; provide a measured reference distance (with two points) or a previously validated calibration."
        )
    else:
        status = "PHYSICAL SCALE ESTABLISHED"
        message = "Physical speed calibration established."
        if method == "reference-distance-single-view-homography":
            reasons.append("Speed accuracy depends on measured distance accuracy and camera focal-length (hfov) assumption.")

    preview_frame = None
    if include_preview:
        preview = frame.copy()
        # Horizon line (dashed blue) and lane segments.
        for seg_coords in perspective["referenceLines"]:
            x1, y1, x2, y2 = [int(round(v)) for v in seg_coords]
            cv2.line(preview, (x1, y1), (x2, y2), (0, 210, 255), 2, cv2.LINE_AA)
        for x in range(0, width, 24):
            cv2.line(preview, (x, int(round(vy))), (min(width - 1, x + 12), int(round(vy))), (255, 160, 0), 1)
        quad = np.array(perspective["referenceQuad"], dtype=np.int32).reshape((-1, 1, 2))
        cv2.polylines(preview, [quad], isClosed=True, color=(80, 230, 80), thickness=2, lineType=cv2.LINE_AA)
        for point in perspective["referenceQuad"]:
            cv2.circle(preview, (int(round(point[0])), int(round(point[1]))), 5, (80, 230, 80), -1)
        cv2.circle(preview, (int(round(vx)), int(round(vy))), 7, (0, 0, 255), 2)
        cv2.drawMarker(preview, (int(round(vx)), int(round(vy))), (0, 0, 255), cv2.MARKER_CROSS, 22, 2)

        if parsed_ref_points is not None and len(parsed_ref_points) == 2:
            p_a = (int(round(parsed_ref_points[0][0])), int(round(parsed_ref_points[0][1])))
            p_b = (int(round(parsed_ref_points[1][0])), int(round(parsed_ref_points[1][1])))
            cv2.line(preview, p_a, p_b, (255, 0, 255), 3, cv2.LINE_AA)
            cv2.circle(preview, p_a, 7, (255, 0, 255), -1)
            cv2.circle(preview, p_b, 7, (255, 0, 255), -1)
            if reference_distance_metres is not None:
                label = f"D = {float(reference_distance_metres):.2f} m"
                mid = ((p_a[0] + p_b[0]) // 2, (p_a[1] + p_b[1]) // 2)
                cv2.putText(preview, label, (max(4, mid[0] - 40), max(20, mid[1] - 10)), cv2.FONT_HERSHEY_SIMPLEX, 0.65, (255, 0, 255), 2, cv2.LINE_AA)

        banner_text = (
            f"SCALE ESTABLISHED ({method})"
            if physical_scale
            else UNAVAILABLE_CALIBRATION_MESSAGE
        )
        banner_color = (20, 150, 20) if physical_scale else (0, 120, 200)
        cv2.rectangle(preview, (8, 8), (min(width - 8, max(560, len(banner_text) * 11 + 20)), 44), (30, 30, 30), -1)
        cv2.putText(preview, banner_text, (16, 32), cv2.FONT_HERSHEY_SIMPLEX, 0.62, banner_color, 2, cv2.LINE_AA)
        preview_frame = encode_frame_jpeg(preview, max_width=960, quality=80)

    return {
        "status": status,
        "code": "PHYSICAL_SCALE_ESTABLISHED" if physical_scale else "CALIBRATION_UNAVAILABLE",
        "message": message,
        "method": method,
        "physicalScaleEstablished": physical_scale,
        "speedPermitted": physical_scale,
        "homography": metric_homography,
        "normalizedHomography": H_height.tolist() if H_height is not None else None,
        "vanishingPoint": [round(float(vx), 1), round(float(perspective["horizonY"]), 1)],
        "horizonY": perspective["horizonY"],
        "referencePoints": perspective["referenceQuad"],
        "referenceLines": perspective["referenceLines"],
        "userReferencePoints": parsed_ref_points,
        "referenceDistanceMetres": float(reference_distance_metres) if reference_distance_metres is not None else None,
        "scaleFactor": scale_value,
        "laneConfidence": perspective["laneConfidence"],
        "lineCount": perspective["lineCount"],
        "supportingLineCount": perspective["supportingLineCount"],
        "hfovDeg": hfov,
        "confidence": round(float(confidence), 3),
        "reasons": reasons,
        "limitations": [
            "Single-view scale uses estimated lane vanishing point and assumed horizontal field of view unless calibrated.",
            "Camera movement invalidates ground-plane speed measurements.",
            "Field speed accuracy must be validated against an independent reference before enforcement use.",
        ],
        "previewFrame": preview_frame,
    }


@app.post("/auto-calibrate")
def auto_calibrate_endpoint(request: AutoCalibrateRequest):
    frame = None
    if request.image:
        encoded = request.image.split(",", 1)[1] if "," in request.image else request.image
        try:
            frame = cv2.imdecode(np.frombuffer(base64.b64decode(encoded), dtype=np.uint8), cv2.IMREAD_COLOR)
        except Exception:
            frame = None
        if frame is None:
            raise HTTPException(status_code=400, detail="The image frame could not be decoded.")
    elif request.videoPath:
        video_path = Path(request.videoPath).resolve()
        storage_root = os.getenv("LANELENS_STORAGE_ROOT")
        if storage_root:
            allowed_root = Path(storage_root).resolve()
            if allowed_root not in video_path.parents:
                raise HTTPException(status_code=403, detail="Video path is outside the configured storage root.")
        if not video_path.is_file():
            raise HTTPException(status_code=404, detail="Video file was not found.")
        cap = cv2.VideoCapture(str(video_path))
        ok, first_frame = cap.read()
        cap.release()
        if not ok or first_frame is None:
            raise HTTPException(status_code=422, detail="The video file could not be decoded.")
        frame = first_frame
    else:
        raise HTTPException(status_code=400, detail="Provide image or videoPath.")

    result = auto_calibrate_scene(
        frame,
        reference_distance_metres=request.referenceDistanceMetres,
        reference_points=request.referencePoints,
        validated_homography=request.validatedHomography,
        hfov_deg=request.hfovDeg,
        include_preview=True,
    )
    result["frameWidth"] = int(frame.shape[1])
    result["frameHeight"] = int(frame.shape[0])
    return result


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


_auto_cal_cache = {}
MAX_AUTO_CAL_CACHE = 64


def _predict_vehicle_boxes(frame, confidence):
    results = model.predict(
        frame,
        conf=max(0.05, min(float(confidence), 0.95)),
        classes=[2, 3, 5, 7],
        verbose=False,
    )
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
    # Suppress cross-class duplicate detections for the same vehicle instance.
    frame_boxes.sort(key=lambda item: item["confidence"], reverse=True)
    deduped = []
    for item in frame_boxes:
        if any(iou(item["bbox"], kept["bbox"]) > 0.62 for kept in deduped):
            continue
        deduped.append(item)
    return deduped


def _plate_ownership_score(plate_bbox, vehicle_bbox):
    """Score how strongly a plate bounding box belongs inside a vehicle box."""
    if not plate_bbox or not vehicle_bbox or len(plate_bbox) != 4 or len(vehicle_bbox) != 4:
        return 0.0
    px1, py1, px2, py2 = [float(v) for v in plate_bbox]
    bx1, by1, bx2, by2 = [float(v) for v in vehicle_bbox]
    pw, ph = max(1.0, px2 - px1), max(1.0, py2 - py1)
    bw, bh = max(1.0, bx2 - bx1), max(1.0, by2 - by1)
    iw = max(0.0, min(px2, bx2) - max(px1, bx1))
    ih = max(0.0, min(py2, by2) - max(py1, by1))
    contain = (iw * ih) / (pw * ph)
    if contain <= 0.0:
        return 0.0
    pcx, pcy = (px1 + px2) / 2.0, (py1 + py2) / 2.0
    dx = abs(pcx - (bx1 + bx2) / 2.0) / bw
    dy = abs(pcy - (by1 + 0.70 * bh)) / bh
    center_score = max(0.0, 1.0 - (dx / 0.5) * 0.5 - min(1.0, dy / 0.4) * 0.5)
    return contain * (0.6 + 0.4 * center_score)


def _resolve_duplicate_plate_statuses(records):
    """Never mark two different tracked vehicles VERIFIED with the same plate."""
    by_plate = {}
    for record in records:
        agg = record.get("aggregate") or {}
        reg = agg.get("registrationNumber")
        if reg and agg.get("status") in ("VERIFIED", "NEEDS REVIEW"):
            by_plate.setdefault(reg, []).append(record)
    for reg, group in by_plate.items():
        verified_group = [r for r in group if (r.get("aggregate") or {}).get("status") == "VERIFIED"]
        if len(verified_group) <= 1:
            continue
        winner = max(
            verified_group,
            key=lambda r: (
                int(r.get("hits") or 0),
                float(r.get("plateConfidence") or r.get("confidence") or 0.0),
            ),
        )
        for loser in verified_group:
            if loser is winner:
                continue
            agg = loser["aggregate"]
            agg["status"] = "NEEDS REVIEW"
            agg["duplicatePlate"] = True
            agg["reason"] = (
                f"Plate {reg} is also claimed by a stronger tracked vehicle; "
                "reviewer confirmation is required before use."
            )


def _run_track_ocr(session_key, frame, detection, frame_token, force=False):
    state = get_track_state(session_key)
    tid = int(detection["trackingId"])
    meta = state.setdefault("ocr_meta", {}).setdefault(tid, {
        "attempts": 0,
        "last_attempt_token": -1000,
        "plateCrop": None,
        "plateBbox": None,
        "engine": None,
        "rawText": None,
        "readingStatus": None,
    })
    aggregate_before = aggregate_plate_reading(session_key, tid, None)
    bw = float(detection["bbox"][2] - detection["bbox"][0])
    bh = float(detection["bbox"][3] - detection["bbox"][1])
    conf = float(detection.get("confidence") or 0.0)
    track_hits = int(state.get("track_meta", {}).get(tid, {}).get("hits", 1))

    should_read = False
    if force:
        should_read = meta["attempts"] < 20
    elif (
        bw >= 38.0
        and bh >= 24.0
        and conf >= 0.25
        and meta["attempts"] < 12
        and track_hits >= 2
    ):
        gap = float(frame_token) - float(meta.get("last_attempt_token", -1000))
        if meta["attempts"] == 0:
            should_read = True
        elif aggregate_before.get("status") == "VERIFIED":
            should_read = gap >= 20 and meta["attempts"] < 6
        else:
            should_read = gap >= 3

    if should_read:
        raw_reading = recognize_plate(frame, detection["bbox"])
        reading = raw_reading
        pb = raw_reading.get("plateBbox")
        if raw_reading.get("status") == "READ" and pb:
            self_score = _plate_ownership_score(pb, detection["bbox"])
            frame_boxes = state.get("frame_boxes") or {}
            best_other = 0.0
            for other_tid, other_box in frame_boxes.items():
                if int(other_tid) == tid:
                    continue
                best_other = max(best_other, _plate_ownership_score(pb, other_box))
            if self_score < 0.35 or best_other > self_score * 1.15 + 0.05:
                reading = {
                    "status": "UNREADABLE",
                    "registrationNumber": None,
                    "rawText": raw_reading.get("rawText"),
                    "confidence": None,
                    "plateCrop": raw_reading.get("plateCrop"),
                    "plateBbox": pb,
                    "engine": raw_reading.get("engine"),
                    "reason": "Plate region is better explained by an overlapping vehicle box on this frame.",
                    "candidates": [],
                }
        meta["attempts"] += 1
        meta["last_attempt_token"] = frame_token
        meta["readingStatus"] = reading.get("status")
        if reading.get("status") == "READ" and reading.get("rawText"):
            meta["rawText"] = reading.get("rawText")
        if reading.get("plateCrop"):
            meta["plateCrop"] = reading.get("plateCrop")
            meta["plateBbox"] = reading.get("plateBbox")
            meta["engine"] = reading.get("engine")
        aggregate = aggregate_plate_reading(session_key, tid, reading)
    else:
        reading = {
            "status": meta.get("readingStatus") or "SKIPPED",
            "registrationNumber": None,
            "rawText": meta.get("rawText"),
            "confidence": None,
            "plateCrop": meta.get("plateCrop"),
            "plateBbox": meta.get("plateBbox"),
            "engine": meta.get("engine"),
            "candidates": [],
        }
        aggregate = aggregate_before

    if not aggregate.get("plateCrop"):
        aggregate["plateCrop"] = meta.get("plateCrop")
        aggregate["plateBbox"] = aggregate.get("plateBbox") or meta.get("plateBbox")
    if not aggregate.get("engine"):
        aggregate["engine"] = meta.get("engine")
    if not aggregate.get("rawText"):
        aggregate["rawText"] = meta.get("rawText")
    return reading, aggregate, meta["attempts"]


def _latch_camera_motion(motion_state, motion):
    if motion.get("status") == "MOVEMENT DETECTED" or motion.get("detected") is True:
        motion_state["latched_movement"] = True
    return bool(motion_state.get("latched_movement", False))


def _cached_live_auto_calibration(session_key, frame, request):
    signature = json.dumps([
        request.referenceDistanceMetres,
        request.referencePoints,
        request.validatedHomography is not None,
        request.hfovDeg,
    ], sort_keys=True)
    entry = _auto_cal_cache.get(session_key)
    call_index = (entry["calls"] + 1) if entry else 1
    recompute = (
        entry is None
        or entry["signature"] != signature
        or (call_index - entry["last_calculated_call"]) >= 25
        or entry.get("width") != frame.shape[1]
        or entry.get("height") != frame.shape[0]
    )
    if recompute:
        while len(_auto_cal_cache) >= MAX_AUTO_CAL_CACHE:
            _auto_cal_cache.pop(next(iter(_auto_cal_cache)), None)
        result = auto_calibrate_scene(
            frame,
            reference_distance_metres=request.referenceDistanceMetres,
            reference_points=request.referencePoints,
            validated_homography=request.validatedHomography,
            hfov_deg=request.hfovDeg,
            include_preview=True,
        )
        _auto_cal_cache[session_key] = {
            "signature": signature,
            "calls": call_index,
            "last_calculated_call": call_index,
            "width": frame.shape[1],
            "height": frame.shape[0],
            "result": result,
        }
        return result, True

    entry["calls"] = call_index
    return entry["result"], False


def detect_frame_auto(request, frame):
    session_key = f"auto:{request.cameraId or 'browser'}:{request.sessionId or 'default'}"
    get_track_state(session_key)
    motion_state = get_camera_motion_state(session_key)
    auto_cal, computed_now = _cached_live_auto_calibration(session_key, frame, request)
    frame_boxes = _predict_vehicle_boxes(frame, request.confidence)
    camera_motion = detect_camera_movement(
        session_key,
        frame,
        foreground_boxes=[item["bbox"] for item in frame_boxes],
    )
    latched_movement = _latch_camera_motion(motion_state, camera_motion)
    physical_scale = bool(auto_cal.get("physicalScaleEstablished"))
    metric_homography = auto_cal.get("homography") if physical_scale and not latched_movement else None
    camera_stable_for_measurement = bool(
        metric_homography is not None and camera_motion["status"] == "STABLE"
    )
    speed_permitted = physical_scale and not latched_movement

    timestamp_value = request.timestamp if request.timestamp is not None else time.time()
    tracked = assign_tracking_ids(frame_boxes, session_key=session_key)
    frame_token = get_track_state(session_key)["frame_number"]
    detections = []
    speed_measurements = []
    plate_aggregates = []
    for detection in tracked:
        measurement = measure_speed(
            session_key,
            detection["trackingId"],
            detection["bbox"],
            timestamp_value,
            metric_homography,
            camera_stable_for_measurement,
        )
        if measurement:
            speed_measurements.append(measurement)
        if not physical_scale:
            speed_reason = UNAVAILABLE_CALIBRATION_MESSAGE
        elif latched_movement:
            speed_reason = "Camera movement was detected in this session; speed measurement is disabled."
        elif camera_motion["status"] != "STABLE":
            speed_reason = f"Camera motion status is {camera_motion['status']}."
        elif not measurement:
            speed_reason = "Insufficient valid tracked displacement for a reliable speed."
        else:
            speed_reason = None

        plate, aggregate, _attempts = _run_track_ocr(
            session_key, frame, detection, frame_token
        )
        plate["plateCrop"] = aggregate.get("plateCrop") or plate.get("plateCrop")
        plate["plateBbox"] = aggregate.get("plateBbox") or plate.get("plateBbox")
        detection["vehicleCrop"] = crop_to_base64(frame, detection["bbox"], margin=0.08)
        detection["ocr"] = plate
        detection["plateAggregate"] = aggregate
        detection["measuredSpeedKmh"] = measurement["speedKmh"] if measurement else None
        detection["speed"] = measurement
        detection["speedStatus"] = "AVAILABLE" if measurement else "UNAVAILABLE"
        detection["speedUnavailableReason"] = speed_reason
        detections.append(detection)

    live_track_meta = get_track_state(session_key).get("track_meta", {})
    _resolve_duplicate_plate_statuses([
        {
            "trackingId": d["trackingId"],
            "hits": int(live_track_meta.get(int(d["trackingId"]), {}).get("hits", 1)),
            "confidence": d.get("confidence"),
            "plateConfidence": (d.get("plateAggregate") or {}).get("confidence"),
            "aggregate": d.get("plateAggregate"),
        }
        for d in detections
    ])
    plate_aggregates = []
    for d in detections:
        agg = d.get("plateAggregate") or {}
        d["ocr"]["status"] = agg.get("status") or d["ocr"].get("status")
        if agg.get("duplicatePlate"):
            d["ocr"]["registrationNumber"] = agg.get("registrationNumber")
            d["ocr"]["reason"] = agg.get("reason")
        plate_aggregates.append({"trackingId": d["trackingId"], **agg})

    calibration_status = (
        "CAMERA MOVEMENT DETECTED"
        if latched_movement
        else ("CALIBRATED" if (speed_permitted and camera_stable_for_measurement) else (
            "CAMERA MOTION UNKNOWN" if speed_permitted else UNAVAILABLE_CALIBRATION_MESSAGE
        ))
    )
    auto_cal_summary = {key: value for key, value in auto_cal.items() if key != "homography"}
    if not computed_now:
        auto_cal_summary["previewFrame"] = None
    return {
        "cameraId": request.cameraId,
        "cameraLabel": request.cameraLabel,
        "frameWidth": int(frame.shape[1]),
        "frameHeight": int(frame.shape[0]),
        "detections": detections,
        "speedMeasurements": speed_measurements,
        "plateAggregates": plate_aggregates,
        "calibrated": physical_scale,
        "cameraMotion": camera_motion,
        "cameraMotionStatus": camera_motion["status"],
        "cameraMovementDetected": latched_movement,
        "autoCalibration": auto_cal_summary,
        "calibrationStatus": calibration_status,
        "physicalScaleEstablished": physical_scale,
        "speedPermitted": speed_permitted,
        "speedUnavailableReason": None if speed_permitted else UNAVAILABLE_CALIBRATION_MESSAGE,
    }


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

    if request.autoCalibrate:
        return detect_frame_auto(request, frame)

    session_key = f"{request.cameraId or 'browser'}:{request.sessionId or 'default'}"
    frame_boxes = _predict_vehicle_boxes(frame, request.confidence)
    camera_motion = detect_camera_movement(
        session_key,
        frame,
        foreground_boxes=[item["bbox"] for item in frame_boxes],
    )
    camera_stable_for_measurement = (
        request.cameraStable and camera_motion["status"] == "STABLE"
    )
    tracked = assign_tracking_ids(frame_boxes, session_key=session_key)
    speed_measurements = []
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


ALLOWED_VIDEO_EXTENSIONS = {".mp4", ".mov", ".webm", ".avi", ".m4v"}


def _optional_float(value):
    if value is None or value == "":
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def _parse_json_maybe(value):
    if value is None or value == "":
        return None
    if isinstance(value, str):
        try:
            return json.loads(value)
        except Exception:
            return None
    return value


def _crop_quality_score(frame, bbox):
    height, width = frame.shape[:2]
    x1 = max(0, int(bbox[0]))
    y1 = max(0, int(bbox[1]))
    x2 = min(width, int(bbox[2]))
    y2 = min(height, int(bbox[3]))
    crop = frame[y1:y2, x1:x2]
    if crop.size == 0 or crop.shape[0] < 4 or crop.shape[1] < 4:
        return 0.0
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    sharpness = float(cv2.Laplacian(gray, cv2.CV_64F).var())
    area = float(crop.shape[0] * crop.shape[1])
    return area * min(1.0, sharpness / 120.0)


def media_timestamp(milliseconds, previous):
    """Reject missing or repeated media timestamps instead of assuming constant FPS."""
    if milliseconds is None or not math.isfinite(milliseconds) or milliseconds < 0:
        return None
    seconds = milliseconds / 1000.0
    return seconds if previous is None or seconds > previous else None


def _analyze_video_generator(
    video_path,
    owns_temp_file,
    confidence,
    reference_distance_metres,
    reference_points,
    validated_homography,
    hfov_deg,
    session_id,
):
    capture = None
    session_key = f"video:{session_id or uuid.uuid4().hex}"
    try:
        if model is None:
            raise RuntimeError("YOLO model is not available on the CV service.")
        capture = cv2.VideoCapture(str(video_path))
        if not capture.isOpened():
            raise RuntimeError("The video file could not be opened for decoding.")
        fps = float(capture.get(cv2.CAP_PROP_FPS) or 0.0)
        frame_count = int(capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        ok, first_frame = capture.read()
        if not ok or first_frame is None or fps <= 0 or width <= 0 or height <= 0:
            raise RuntimeError("The video metadata or first frame is invalid and cannot be processed.")
        reported_count = frame_count
        if frame_count <= 0:
            frame_count = max(1, int(round(fps * 10)))

        auto_cal = auto_calibrate_scene(
            first_frame,
            reference_distance_metres=reference_distance_metres,
            reference_points=reference_points,
            validated_homography=validated_homography,
            hfov_deg=hfov_deg,
            include_preview=True,
        )
        physical_scale = bool(auto_cal.get("physicalScaleEstablished"))
        metric_homography = auto_cal.get("homography") if physical_scale else None

        auto_cal_public = {k: v for k, v in auto_cal.items() if k != "normalizedHomography"}
        yield json.dumps({
            "type": "calibration",
            "stage": "Scene calibration estimated",
            "autoCalibration": auto_cal_public,
            "physicalScaleEstablished": physical_scale,
            "speedPermitted": physical_scale,
        }) + "\n"

        conf_value = max(0.05, min(float(confidence or 0.25), 0.95))
        assign_tracking_ids([], session_key=session_key, reset=True)
        stride = max(1, int(round(fps / 12.0)))
        motion_state = get_camera_motion_state(session_key)
        camera_movement_detected = False
        last_boxes = []
        video_tracks = {}
        last_progress_value = 0.0
        last_progress_wall = 0.0
        decoded = 0
        last_pts = None
        timing_valid = True
        current_frame = first_frame
        start_wall_ts = time.time()
        wall_start = datetime.now(timezone.utc).isoformat()

        while True:
            if decoded > 0:
                ok, next_frame = capture.read()
                if not ok or next_frame is None:
                    break
                current_frame = next_frame
            frame_number = decoded
            # Browser recordings can skip frames while the encoder is busy.
            # The frame index divided by nominal FPS can substantially overstate speed.
            pts = media_timestamp(capture.get(cv2.CAP_PROP_POS_MSEC), last_pts)
            if pts is None:
                timing_valid = False
            else:
                last_pts = pts
            timestamp_seconds = pts if pts is not None else frame_number / fps
            decoded += 1

            if frame_number % stride == 0:
                last_boxes = _predict_vehicle_boxes(current_frame, conf_value)
            motion = detect_camera_movement(
                session_key,
                current_frame,
                foreground_boxes=[item["bbox"] for item in last_boxes],
            )
            if _latch_camera_motion(motion_state, motion):
                camera_movement_detected = True

            if frame_number % stride == 0:
                tracked = assign_tracking_ids(
                    [{**item, "frameNumber": frame_number} for item in last_boxes],
                    session_key=session_key,
                )
                frame_token = get_track_state(session_key)["frame_number"]
                speed_permitted_now = bool(
                    physical_scale and timing_valid
                    and not camera_movement_detected
                    and motion["status"] == "STABLE"
                )
                for detection in tracked:
                    tid = int(detection["trackingId"])
                    measurement = measure_speed(
                        session_key,
                        tid,
                        detection["bbox"],
                        timestamp_seconds,
                        metric_homography if speed_permitted_now else None,
                        speed_permitted_now,
                    )
                    _plate, aggregate, attempts = _run_track_ocr(
                        session_key, current_frame, detection, frame_token
                    )
                    info = video_tracks.get(tid)
                    if info is None:
                        info = {
                            "trackingId": tid,
                            "vehicleCategory": detection["vehicleCategory"],
                            "confidence": float(detection["confidence"]),
                            "bbox": detection["bbox"],
                            "frameNumber": frame_number,
                            "timestampSeconds": round(timestamp_seconds, 4),
                            "firstSeenSeconds": round(timestamp_seconds, 4),
                            "lastSeenSeconds": round(timestamp_seconds, 4),
                            "hits": 1,
                            "vehicleCrop": None,
                            "evidenceFrame": None,
                            "evidenceTimestampSeconds": round(timestamp_seconds, 4),
                            "bestQualityScore": -1.0,
                            "lastEvidenceSample": -100,
                            "plateCropFallback": None,
                            "plateBboxFallback": None,
                            "engineFallback": None,
                            "speedObs": [],
                            "verifiedPlate": False,
                        }
                        video_tracks[tid] = info
                    else:
                        info["hits"] += 1
                        info["lastSeenSeconds"] = round(timestamp_seconds, 4)
                        info["bbox"] = detection["bbox"]
                        if float(detection["confidence"]) > info["confidence"]:
                            info["confidence"] = float(detection["confidence"])

                    if aggregate.get("status") == "VERIFIED":
                        info["verifiedPlate"] = True
                    if aggregate.get("plateCrop"):
                        info["plateCropFallback"] = aggregate.get("plateCrop")
                        info["plateBboxFallback"] = aggregate.get("plateBbox")
                        info["engineFallback"] = aggregate.get("engine")
                    info["ocrAttempts"] = attempts

                    quality = _crop_quality_score(current_frame, detection["bbox"])
                    if info["vehicleCrop"] is None or (
                        quality > info["bestQualityScore"] * 1.05
                        and (frame_token - info["lastEvidenceSample"]) >= 4
                    ):
                        v_crop = crop_to_base64(current_frame, detection["bbox"], margin=0.08)
                        e_frame = encode_frame_jpeg(current_frame, max_width=1280, quality=80)
                        if v_crop:
                            info["vehicleCrop"] = v_crop
                            info["bbox"] = detection["bbox"]
                        if e_frame:
                            info["evidenceFrame"] = e_frame
                            info["frameNumber"] = frame_number
                            info["evidenceTimestampSeconds"] = round(timestamp_seconds, 4)
                        info["bestQualityScore"] = max(info["bestQualityScore"], quality)
                        info["lastEvidenceSample"] = frame_token

                    if measurement:
                        info["speedObs"].append(measurement)
                        info["speedLastMeasurement"] = measurement

            now_wall = time.monotonic()
            if now_wall - last_progress_wall >= 0.3 or decoded >= frame_count:
                progress_value = min(99.0, max(last_progress_value, round((decoded / max(1, frame_count)) * 99.0, 2)))
                last_progress_value = progress_value
                last_progress_wall = now_wall
                plates_verified = sum(1 for item in video_tracks.values() if item.get("verifiedPlate"))
                tracks_with_speed = sum(1 for item in video_tracks.values() if item.get("speedObs"))
                yield json.dumps({
                    "type": "progress",
                    "stage": "Detecting, tracking and reading plates",
                    "progress": progress_value,
                    "frameNumber": frame_number,
                    "processedFrames": decoded,
                    "totalFrames": frame_count,
                    "vehiclesDetected": len(video_tracks),
                    "platesRecognized": plates_verified,
                    "speedMeasurements": tracks_with_speed,
                    "cameraMotionStatus": motion["status"],
                    "cameraMovementDetected": camera_movement_detected,
                    "elapsedProcessingSeconds": round(time.time() - start_wall_ts, 2),
                }) + "\n"

        if decoded == 0:
            raise RuntimeError("No video frames could be decoded.")

        final_speed_permitted = bool(physical_scale and timing_valid and not camera_movement_detected)
        vehicles = []
        for tid in sorted(video_tracks.keys(), key=lambda key: (video_tracks[key]["firstSeenSeconds"], key)):
            info = video_tracks[tid]
            if info["hits"] < 2 and not info.get("verifiedPlate") and not info["speedObs"]:
                # Single-frame detector flickers are not stable tracks.
                continue
            aggregate = aggregate_plate_reading(session_key, tid, None)
            if not aggregate.get("plateCrop"):
                aggregate["plateCrop"] = info.get("plateCropFallback")
                aggregate["plateBbox"] = aggregate.get("plateBbox") or info.get("plateBboxFallback")
            if not aggregate.get("engine"):
                aggregate["engine"] = info.get("engineFallback")

            summary = summarize_track_speed(info["speedObs"])
            reliable = bool(final_speed_permitted and summary["reliable"])
            measured_speed = summary["speedKmh"] if reliable else None
            speed_out = {
                "speedKmh": measured_speed,
                "reliable": reliable,
                "confidence": summary.get("confidence") if reliable else None,
                "speedSampleCount": summary.get("speedSampleCount", 0),
                "measurementCount": summary.get("measurementCount", 0),
                "speedIntervalSeconds": summary.get("speedIntervalSeconds", 0.0),
            }
            if not physical_scale:
                unavailable_reason = UNAVAILABLE_CALIBRATION_MESSAGE
            elif camera_movement_detected:
                unavailable_reason = "Camera movement detected during video; speed measurements are rejected."
            elif not timing_valid:
                unavailable_reason = "Video timestamps are missing or out of order."
            elif not reliable:
                unavailable_reason = "Insufficient stable tracked displacement for a reliable speed measurement."
            else:
                unavailable_reason = None

            plate_status = aggregate.get("status") or "UNREADABLE"
            registration = aggregate.get("registrationNumber") if plate_status in ("VERIFIED", "NEEDS REVIEW") else None
            wall_iso = (
                datetime.fromisoformat(wall_start)
                + timedelta(seconds=float(info["evidenceTimestampSeconds"]))
            ).isoformat()
            ocr_payload = {
                "status": plate_status,
                "registrationNumber": registration,
                "rawText": aggregate.get("rawText"),
                "confidence": aggregate.get("confidence"),
                "engine": aggregate.get("engine"),
                "plateCrop": aggregate.get("plateCrop"),
                "plateBbox": aggregate.get("plateBbox"),
                "reason": aggregate.get("reason"),
                "sampleCount": aggregate.get("sampleCount", 0),
                "agreement": aggregate.get("agreement"),
            }
            vehicles.append({
                "trackingId": tid,
                "vehicleCategory": info["vehicleCategory"],
                "confidence": round(info["confidence"], 4),
                "bbox": info["bbox"],
                "frameNumber": info["frameNumber"],
                "timestampSeconds": info["evidenceTimestampSeconds"],
                "timestamp": wall_iso,
                "firstSeenSeconds": info["firstSeenSeconds"],
                "lastSeenSeconds": info["lastSeenSeconds"],
                "hits": info["hits"],
                "vehicleCrop": info["vehicleCrop"],
                "evidenceFrame": info["evidenceFrame"],
                "ocr": ocr_payload,
                "plateAggregate": aggregate,
                "plateStatus": plate_status,
                "registrationNumber": registration,
                "plateConfidence": aggregate.get("confidence"),
                "ocrSampleCount": info.get("ocrAttempts", 0),
                "speed": speed_out,
                "measuredSpeedKmh": measured_speed,
                "speedReliable": reliable,
                "speedIntervalSeconds": speed_out["speedIntervalSeconds"],
                "speedSampleCount": speed_out["speedSampleCount"],
                "speedUnavailableReason": unavailable_reason,
            })

        dedupe_records = []
        for item in vehicles:
            agg = dict(item.get("plateAggregate") or {})
            agg["status"] = item["plateStatus"]
            item["plateAggregate"] = agg
            dedupe_records.append({
                "trackingId": item["trackingId"],
                "hits": item["hits"],
                "confidence": item["confidence"],
                "plateConfidence": item.get("plateConfidence"),
                "aggregate": agg,
                "vehicle": item,
            })
        _resolve_duplicate_plate_statuses(dedupe_records)
        for rec in dedupe_records:
            item = rec["vehicle"]
            agg = rec["aggregate"]
            item["plateStatus"] = agg.get("status") or "UNREADABLE"
            item["ocr"]["status"] = item["plateStatus"]
            if agg.get("duplicatePlate"):
                item["ocr"]["reason"] = agg.get("reason")
                item["ocr"]["agreement"] = agg.get("agreement")

        auto_cal_final = {
            key: value for key, value in auto_cal_public.items() if key != "previewFrame"
        }
        auto_cal_final["speedPermitted"] = final_speed_permitted
        limitations = list(auto_cal_final.get("limitations") or [])
        limitations.append("Plate OCR candidates require reviewer confirmation unless multi-frame consensus is VERIFIED.")
        limitations.append("Synthetic test fixtures verify pipeline logic, not real-world road accuracy.")
        yield json.dumps({
            "type": "final",
            "stage": "Completed",
            "progress": 100,
            "video": {
                "width": width,
                "height": height,
                "fps": fps,
                "frameCount": max(frame_count, decoded),
                "decodedFrames": decoded,
                "durationSeconds": round(max(last_pts + 1 / fps, reported_count / fps if reported_count > decoded else 0), 3) if timing_valid else None,
                "timingValid": timing_valid,
            },
            "autoCalibration": auto_cal_final,
            "calibrationStatus": (
                "CAMERA MOVEMENT DETECTED"
                if camera_movement_detected
                else auto_cal_final["status"]
            ),
            "speedPermitted": final_speed_permitted,
            "physicalScaleEstablished": physical_scale,
            "cameraMovementDetected": camera_movement_detected,
            "vehicles": vehicles,
            "vehiclesDetected": len(vehicles),
            "platesRecognized": sum(1 for item in vehicles if item["plateStatus"] == "VERIFIED"),
            "speedMeasurements": sum(1 for item in vehicles if item["speedReliable"]),
            "limitations": limitations,
        }) + "\n"
    except Exception as exc:
        import traceback

        traceback.print_exc()
        yield json.dumps({"type": "error", "detail": str(exc)}) + "\n"
    finally:
        if capture is not None:
            try:
                capture.release()
            except Exception:
                pass
        track_states.pop(session_key, None)
        camera_motion_states.pop(session_key, None)
        if owns_temp_file:
            try:
                os.unlink(video_path)
            except OSError:
                pass


@app.post("/analyze-video")
async def analyze_video(request: Request):
    content_type = (request.headers.get("content-type") or "").lower()
    video_path = None
    owns_temp_file = False
    confidence = 0.25
    reference_distance_metres = None
    reference_points = None
    validated_homography = None
    hfov_deg = None
    session_id = None

    if content_type.startswith("multipart/form-data"):
        async with request.form() as form:
            upload = form.get("video") or form.get("file")
            if upload is None or not hasattr(upload, "read"):
                raise HTTPException(status_code=400, detail="A video file field named 'video' is required.")
            filename = getattr(upload, "filename", None) or "video.mp4"
            suffix = Path(filename).suffix.lower()
            if suffix not in ALLOWED_VIDEO_EXTENSIONS:
                raise HTTPException(
                    status_code=415,
                    detail="Only MP4, MOV, WebM, AVI, or M4V video files are supported.",
                )
            confidence = _optional_float(form.get("confidence")) or 0.25
            reference_distance_metres = _optional_float(form.get("referenceDistanceMetres"))
            reference_points = _parse_json_maybe(form.get("referencePoints"))
            validated_homography = _parse_json_maybe(form.get("validatedHomography"))
            hfov_deg = _optional_float(form.get("hfovDeg"))
            session_id = str(form.get("sessionId")) if form.get("sessionId") else None

            with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as temporary:
                video_path = temporary.name
                owns_temp_file = True
                total_written = 0
                while True:
                    chunk = await upload.read(4 * 1024 * 1024)
                    if not chunk:
                        break
                    temporary.write(chunk)
                    total_written += len(chunk)
            if total_written == 0:
                try:
                    os.unlink(video_path)
                except OSError:
                    pass
                raise HTTPException(status_code=400, detail="The uploaded video file is empty.")
    else:
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="Expected multipart video upload or JSON videoPath.")
        if not isinstance(body, dict) or not body.get("videoPath"):
            raise HTTPException(status_code=400, detail="Provide multipart 'video' upload or JSON videoPath.")
        candidate = Path(str(body["videoPath"])).resolve()
        storage_root = os.getenv("LANELENS_STORAGE_ROOT")
        if storage_root:
            allowed_root = Path(storage_root).resolve()
            if allowed_root != candidate and allowed_root not in candidate.parents:
                raise HTTPException(status_code=403, detail="Video path is outside the configured storage root.")
        if candidate.suffix.lower() not in ALLOWED_VIDEO_EXTENSIONS:
            raise HTTPException(status_code=415, detail="Unsupported video file extension.")
        if not candidate.is_file():
            raise HTTPException(status_code=404, detail="Video file was not found.")
        video_path = str(candidate)
        owns_temp_file = False
        confidence = _optional_float(body.get("confidence")) or 0.25
        reference_distance_metres = _optional_float(body.get("referenceDistanceMetres"))
        reference_points = _parse_json_maybe(body.get("referencePoints"))
        validated_homography = _parse_json_maybe(body.get("validatedHomography"))
        hfov_deg = _optional_float(body.get("hfovDeg"))
        session_id = str(body.get("sessionId")) if body.get("sessionId") else None

    # Validate container, stream metadata and first frame BEFORE streaming a response.
    probe = cv2.VideoCapture(str(video_path))
    try:
        opened = probe.isOpened()
        fps = float(probe.get(cv2.CAP_PROP_FPS) or 0.0)
        frame_count = int(probe.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
        width = int(probe.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(probe.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        ok, first_frame = probe.read() if opened else (False, None)
    finally:
        probe.release()
    if not opened or not ok or first_frame is None or fps <= 0 or width <= 0 or height <= 0:
        if owns_temp_file and video_path:
            try:
                os.unlink(video_path)
            except OSError:
                pass
        raise HTTPException(
            status_code=422,
            detail="The uploaded file could not be decoded as a valid video (check codec, container and frame data).",
        )

    generator = _analyze_video_generator(
        video_path,
        owns_temp_file,
        confidence,
        reference_distance_metres,
        reference_points,
        validated_homography,
        hfov_deg,
        session_id,
    )

    return StreamingResponse(
        generator,
        media_type="application/x-ndjson",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@app.post("/validate-motion-file")
def validate_motion_file(request: ValidateMotionFileRequest):
    video_path = Path(request.videoPath).resolve()
    storage_root = os.getenv("LANELENS_STORAGE_ROOT")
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
    storage_root = os.getenv("LANELENS_STORAGE_ROOT")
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
