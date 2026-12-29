"""Bounded, stateless inference for the free demo. Never mounts the admin API."""
import os
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from threading import Lock

import cv2
import numpy as np
import onnxruntime as ort
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, RedirectResponse
from PIL import Image, UnidentifiedImageError
from rapidocr import RapidOCR
from starlette.concurrency import run_in_threadpool
import app as vision

MODEL = Path(__file__).with_name("yolo11n.onnx")
CLASSES = {2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
MAX_BYTES = 500_000
slot = Lock()
cv2.setNumThreads(1)


def load_detector():
    options = ort.SessionOptions()
    options.intra_op_num_threads = 1
    options.inter_op_num_threads = 1
    options.enable_cpu_mem_arena = False
    return ort.InferenceSession(str(MODEL), options, providers=["CPUExecutionProvider"])


def load_reader():
    vision.ocr_model = RapidOCR(params={
        "EngineConfig.onnxruntime.intra_op_num_threads": 1,
        "EngineConfig.onnxruntime.inter_op_num_threads": 1,
        "Global.log_level": "error",
        "Det.limit_side_len": 480,
    })
    vision.ocr_backend_name = "RapidOCR"


@asynccontextmanager
async def lifespan(api):
    api.state.detector = load_detector()
    load_reader()
    yield


api = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
api.add_middleware(CORSMiddleware, allow_origins=[
    x.strip() for x in os.getenv("APP_ORIGINS", "https://lanelens-nu.vercel.app").split(",")
], allow_methods=["GET", "POST"], allow_headers=["Content-Type"])


@api.get("/")
async def home():
    return RedirectResponse("https://lanelens-nu.vercel.app/")


@api.get("/health")
async def health():
    return {"status": "ok", "service": "LaneLens", "detector": "YOLO11n",
            "ocr": "RapidOCR", "storage": "none", "version": os.getenv("RENDER_GIT_COMMIT", "local")[:8]}


def decode(data):
    try:
        with Image.open(BytesIO(data), formats=["JPEG"]) as image:
            if min(image.size) < 8 or max(image.size) > 1280 or image.width * image.height > 950000:
                raise HTTPException(413, "Use a smaller frame.")
            return cv2.cvtColor(np.asarray(image.convert("RGB")), cv2.COLOR_RGB2BGR)
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise HTTPException(400, "Frame must be a readable JPEG.")


def detect(session, frame):
    h, w = frame.shape[:2]
    scale = min(640 / w, 384 / h)
    nw, nh = max(1, round(w * scale)), max(1, round(h * scale))
    left, top = (640 - nw) // 2, (384 - nh) // 2
    padded = np.full((384, 640, 3), 114, dtype=np.uint8)
    padded[top:top + nh, left:left + nw] = cv2.resize(frame, (nw, nh))
    tensor = cv2.dnn.blobFromImage(padded, 1/255, swapRB=True)
    pred = session.run(None, {session.get_inputs()[0].name: tensor})[0][0].T
    ids = pred[:, 4:].argmax(axis=1)
    scores = pred[np.arange(len(pred)), ids + 4]
    keep = np.where(np.isin(ids, list(CLASSES)) & (scores >= .25))[0]
    results = []
    for i in keep[np.argsort(-scores[keep])]:
        cx, cy, bw, bh = map(float, pred[i, :4])
        x1, y1 = max(0, (cx - bw/2 - left) / scale), max(0, (cy - bh/2 - top) / scale)
        x2, y2 = min(w, (cx + bw/2 - left) / scale), min(h, (cy + bh/2 - top) / scale)
        rect = [x1, y1, x2, y2]
        if x2 <= x1 or y2 <= y1 or any(vision.iou(rect, old[0]) > .5 for old in results):
            continue
        results.append((rect, {"class": CLASSES[int(ids[i])], "score": float(scores[i]),
                               "bbox": [x1, y1, x2 - x1, y2 - y1]}))
        if len(results) == 30:
            break
    return [item for _, item in results]


def infer(kind, data):
    frame = decode(data)
    if kind == "detect":
        return {"predictions": detect(api.state.detector, frame)}
    h, w = frame.shape[:2]
    # Try full vehicle text before attempting a tighter plate crop.
    scale = min(1, 320 / max(w, h))
    if scale < 1:
        frame = cv2.resize(frame, (max(1, round(w*scale)), max(1, round(h*scale))))
    for item in vision.extract_ocr_text(vision.ocr_model, "RapidOCR", frame):
        if item["valid"] and item["confidence"] >= .75:
            return {"plate": item["normalized"], "confidence": round(100 * item["confidence"], 1), "crop": None}
    candidates = vision.detect_plate_candidates(frame, [0, 0, frame.shape[1], frame.shape[0]])
    if candidates:
        crop = vision.improve_plate_crop(candidates[0]["crop"])
        for item in vision.extract_ocr_text(vision.ocr_model, "RapidOCR", crop):
            if item["valid"] and item["confidence"] >= .75:
                return {"plate": item["normalized"], "confidence": round(100 * item["confidence"], 1),
                        "crop": vision.encode_crop(crop)}
    return {"plate": "", "confidence": 0, "crop": None}


@api.post("/v1/{kind}")
async def process(kind: str, request: Request):
    if kind not in ("detect", "plate"):
        raise HTTPException(404)
    if request.headers.get("content-type") != "image/jpeg":
        raise HTTPException(415, "Send a single JPEG frame.")
    size = request.headers.get("content-length", "")
    if not size.isdigit() or len(size) > 6 or int(size) > MAX_BYTES:
        raise HTTPException(413, "Frame too large.")
    if not slot.acquire(blocking=False):
        raise HTTPException(429, "Another frame is processing.", headers={"Retry-After": "1"})
    try:
        data = await request.body()
        if len(data) > MAX_BYTES:
            raise HTTPException(413)
        result = await run_in_threadpool(infer, kind, data)
        return JSONResponse(result, headers={"Cache-Control": "no-store"})
    finally:
        slot.release()
