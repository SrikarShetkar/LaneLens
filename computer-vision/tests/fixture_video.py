"""Synthetic perspective-road video generator for LaneLens controlled tests.

Renders a geometrically consistent, textured road plane with photographic vehicle
sprites and legible Indian number plates. Ground positions are computed from a
known camera height and hfov through the exact inverse of the CV service's
single-view height homography, so ground-truth speeds (km/h) are known precisely.

These fixtures verify pipeline correctness and math consistency ONLY. They do not
prove real-world road OCR or speed accuracy.
"""

import argparse
import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

CV_DIR = Path(__file__).resolve().parents[1]
if str(CV_DIR) not in sys.path:
    sys.path.insert(0, str(CV_DIR))

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"

WIDTH = 1280
HEIGHT = 720
FPS = 25.0
H_CAM_M = 3.2
HFOV_DEG = 16.8
VP_X = WIDTH / 2.0
VP_Y = 200.0

MAIN_LANE_X = 1.75
SECOND_LANE_X = -1.75
REF_Z1_M = 42.0
REF_Z2_M = 62.0
REF_DISTANCE_M = REF_Z2_M - REF_Z1_M  # 20.0 m
REF_X = -3.5

FONT_CANDIDATES = [
    r"C:\Windows\Fonts\arialbd.ttf",
    r"C:\Windows\Fonts\arial.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
]

_plate_cache = {}
_bias_cache = {}
_homography_cache = None
_h_img_cache = None


def _font_path():
    for candidate in FONT_CANDIDATES:
        if Path(candidate).is_file():
            return candidate
    return None


def _homographies():
    global _homography_cache, _h_img_cache
    if _homography_cache is None:
        import app as cvapp

        h_height, _normal = cvapp._compute_height_homography(
            VP_X, VP_Y, WIDTH, HEIGHT, HFOV_DEG
        )
        _homography_cache = h_height
        _h_img_cache = np.linalg.inv(h_height)
    return _homography_cache, _h_img_cache


def ground_to_px(x_m, z_m):
    """Project real ground coordinates (metres ahead, metres lateral) to pixels."""
    _h_height, h_img = _homographies()
    vec = h_img @ np.array([x_m / H_CAM_M, z_m / H_CAM_M, 1.0], dtype=np.float64)
    return (float(vec[0] / vec[2]), float(vec[1] / vec[2]))


def reference_points_px():
    return [list(ground_to_px(REF_X, REF_Z1_M)), list(ground_to_px(REF_X, REF_Z2_M))]


def make_plate_image(text, width_px, height_px):
    key = (str(text), int(width_px), int(height_px))
    if key in _plate_cache:
        return _plate_cache[key]
    width_px, height_px = max(24, int(width_px)), max(10, int(height_px))
    pil = Image.new("RGB", (width_px, height_px), (242, 242, 238))
    draw = ImageDraw.Draw(pil)
    draw.rectangle(
        [0, 0, width_px - 1, height_px - 1],
        outline=(20, 20, 20),
        width=max(1, round(height_px * 0.05)),
    )
    fp = _font_path()
    fsize = max(7, int(height_px * 0.70))
    font = None
    while fsize > 6:
        font = ImageFont.truetype(fp, fsize) if fp else ImageFont.load_default()
        tw = draw.textlength(text, font=font)
        if tw <= width_px * 0.86:
            break
        fsize -= 1
    bb = draw.textbbox((0, 0), text, font=font)
    tw = draw.textlength(text, font=font)
    th = bb[3] - bb[1]
    draw.text(
        ((width_px - tw) / 2 - bb[0], (height_px - th) / 2 - bb[1]),
        text,
        font=font,
        fill=(15, 15, 15),
    )
    bgr = cv2.cvtColor(np.array(pil), cv2.COLOR_RGB2BGR)
    _plate_cache[key] = bgr
    return bgr


def load_sprite(filename):
    sprite = cv2.imread(str(FIXTURES_DIR / filename), cv2.IMREAD_COLOR)
    if sprite is None:
        raise FileNotFoundError(f"Missing sprite fixture: {FIXTURES_DIR / filename}")
    return sprite


def sprite_alignment_bias(sprite, width_m=1.8):
    """Measure YOLO box bottom/center offset relative to sprite edges so contact points align."""
    key = (sprite.shape[1], sprite.shape[0], round(float(width_m), 3))
    if key in _bias_cache:
        return _bias_cache[key]
    import app as cvapp

    if cvapp.model is None:
        from ultralytics import YOLO

        model_path = CV_DIR / "yolo11n.pt"
        cvapp.model = YOLO(str(model_path))

    sw, sh = sprite.shape[1], sprite.shape[0]
    w_px = 220
    h_px = int(round(w_px * sh / sw))
    canvas = np.full((HEIGHT, WIDTH, 3), (95, 95, 98), dtype=np.uint8)
    x1 = 500
    y2 = 600
    y1 = y2 - h_px
    resized = cv2.resize(sprite, (w_px, h_px), interpolation=cv2.INTER_AREA)
    canvas[y1:y2, x1:x1 + w_px] = resized
    boxes = cvapp._predict_vehicle_boxes(canvas, 0.2)
    if boxes:
        best = max(boxes, key=lambda item: item["confidence"])
        bx1, by1, bx2, by2 = best["bbox"]
        bottom_bias = y2 - by2  # add to placement bottom so YOLO y2 lands on target ground v
        cx_bias = ((bx1 + bx2) / 2.0) - (x1 + w_px / 2.0)
    else:
        bottom_bias = 0.0
        cx_bias = 0.0
    _bias_cache[key] = (bottom_bias, cx_bias)
    return _bias_cache[key]


def build_road_background():
    rng = np.random.default_rng(7)
    img = np.full((HEIGHT, WIDTH, 3), (185, 205, 230), dtype=np.uint8)
    horizon_row = int(round(VP_Y))
    img[horizon_row:, :] = (95, 135, 80)
    for bx in range(0, WIDTH, 37):
        bh = int(rng.integers(18, 65))
        col = (
            int(rng.integers(110, 160)),
            int(rng.integers(115, 155)),
            int(rng.integers(110, 150)),
        )
        cv2.rectangle(
            img,
            (bx, horizon_row - bh),
            (min(WIDTH - 1, bx + 30), horizon_row + 8),
            col,
            -1,
        )

    p_ln = ground_to_px(-5.4, 8.0)
    p_rn = ground_to_px(5.4, 8.0)
    p_lf = ground_to_px(-5.4, 600.0)
    p_rf = ground_to_px(5.4, 600.0)
    poly = np.array(
        [
            [p_lf[0], p_lf[1]],
            [p_rf[0], p_rf[1]],
            [p_rn[0], min(HEIGHT - 1, p_rn[1])],
            [p_ln[0], min(HEIGHT - 1, p_ln[1])],
        ],
        dtype=np.int32,
    )
    cv2.fillPoly(img, [poly], (80, 80, 84))
    mask = np.zeros((HEIGHT, WIDTH), dtype=np.uint8)
    cv2.fillPoly(mask, [poly], 255)
    noise = rng.normal(0, 7, (HEIGHT, WIDTH)).astype(np.float32)
    for c in range(3):
        ch = img[:, :, c].astype(np.float32)
        ch[mask > 0] = np.clip(ch[mask > 0] + noise[mask > 0], 0, 255)
        img[:, :, c] = ch.astype(np.uint8)

    for zp in [32, 45, 62, 85, 115]:
        for xc in [-2.6, 0.0, 2.6]:
            a = ground_to_px(xc - 0.25, zp)
            b = ground_to_px(xc + 0.25, zp + 0.6)
            cv2.rectangle(
                img,
                (int(a[0]), int(b[1])),
                (int(b[0]), int(a[1])),
                (92, 92, 95),
                -1,
            )

    for x, color, wm in [
        (-5.0, (230, 230, 225), 0.15),
        (-3.5, (235, 235, 230), 0.16),
        (3.5, (235, 235, 230), 0.16),
        (5.0, (230, 230, 225), 0.15),
    ]:
        z_vals = np.geomspace(8.0, 500.0, 400)
        left_px = [ground_to_px(x - wm / 2, z) for z in z_vals]
        right_px = [ground_to_px(x + wm / 2, z) for z in z_vals[::-1]]
        poly_l = np.array(
            [[u, min(HEIGHT - 1, v)] for u, v in (left_px + right_px)],
            dtype=np.int32,
        )
        cv2.fillPoly(img, [poly_l], color)

    focal = (WIDTH / 2.0) / math.tan(math.radians(HFOV_DEG) / 2.0)
    for side_x in [-6.8, 6.8]:
        for z in [18, 28, 42, 62, 90, 130, 180]:
            ub, vb = ground_to_px(side_x, z)
            ph_px = int(round(focal * 1.1 / z))
            pw_px = max(3, int(round(focal * 0.12 / z)))
            x0 = int(round(ub))
            y1 = int(round(vb))
            cv2.rectangle(
                img,
                (x0 - pw_px, max(0, y1 - ph_px)),
                (x0 + pw_px, y1),
                (210, 210, 210),
                -1,
            )
            cv2.rectangle(
                img,
                (x0 - pw_px, max(0, y1 - ph_px // 2 - 4)),
                (x0 + pw_px, max(0, y1 - ph_px // 2)),
                (30, 30, 180),
                -1,
            )
    return img


def composite_vehicle(scene, sprite, x_m, z_m, width_m, plate_text=None):
    p_left = ground_to_px(x_m - width_m / 2.0, z_m)
    p_right = ground_to_px(x_m + width_m / 2.0, z_m)
    _u_bottom, v_bottom = ground_to_px(x_m, z_m)
    w_px = int(round(abs(p_right[0] - p_left[0])))
    sh, sw = sprite.shape[:2]
    h_px = int(round(w_px * sh / sw))
    if w_px < 8 or h_px < 8:
        return None
    bottom_bias, cx_bias = sprite_alignment_bias(sprite, width_m)
    u_cx = (p_left[0] + p_right[0]) / 2.0 - cx_bias
    x1 = int(round(u_cx - w_px / 2.0))
    y2 = int(round(v_bottom + bottom_bias))
    y1 = y2 - h_px
    interp = cv2.INTER_AREA if w_px < sw else cv2.INTER_CUBIC
    resized = cv2.resize(sprite, (w_px, h_px), interpolation=interp).copy()
    if plate_text:
        pw = max(24, int(round(w_px * 0.62)))
        ph = max(10, int(round(pw / 3.4)))
        plate = make_plate_image(plate_text, pw, ph)
        px1 = (w_px - pw) // 2
        py1 = int(round(h_px * 0.72 - ph / 2.0))
        py1 = max(0, min(h_px - ph, py1))
        resized[py1:py1 + ph, px1:px1 + pw] = plate

    hs, ws = scene.shape[:2]
    sx1, sy1 = max(0, x1), max(0, y1)
    sx2, sy2 = min(ws, x1 + w_px), min(hs, y2)
    if sx2 <= sx1 or sy2 <= sy1:
        return None
    scene[sy1:sy2, sx1:sx2] = resized[sy1 - y1:sy2 - y1, sx1 - x1:sx2 - x1]
    return [x1, y1, x1 + w_px, y2]


def generate_video(
    out_path,
    speed_kmh=78.0,
    plate="MH12AB1234",
    second_speed_kmh=52.0,
    second_plate="KA05CD4821",
    duration=None,
    include_second=True,
    shake_at_seconds=None,
    reference_distance_metres=None,
):
    out_path = Path(out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    speed_kmh = float(speed_kmh)
    v_ms = speed_kmh / 3.6
    if duration is None:
        duration = 4.2 if speed_kmh < 60.0 else 3.8
    duration = float(duration)
    frame_count = max(10, int(round(duration * FPS)))
    # Land near the lower road zone (~27 m ahead) at the end of the clip.
    z0_main = v_ms * duration + 27.0

    v2_ms = float(second_speed_kmh) / 3.6
    z0_second = v2_ms * duration + 34.0

    ref_dist = (
        float(reference_distance_metres)
        if reference_distance_metres is not None
        else REF_DISTANCE_M
    )

    road = build_road_background()
    main_sprite = load_sprite("car_c.png")
    second_sprite = load_sprite("car_e.png") if include_second else None

    writer = cv2.VideoWriter(
        str(out_path),
        cv2.VideoWriter_fourcc(*"mp4v"),
        FPS,
        (WIDTH, HEIGHT),
    )
    if not writer.isOpened():
        raise RuntimeError(f"Could not open VideoWriter for {out_path}")

    try:
        for fn in range(frame_count):
            t = fn / FPS
            frame = road.copy()
            if second_sprite is not None:
                z2 = z0_second - v2_ms * t
                if z2 > 12.0:
                    composite_vehicle(
                        frame, second_sprite, SECOND_LANE_X, z2, 1.85, second_plate
                    )
            z1 = z0_main - v_ms * t
            if z1 > 10.0:
                composite_vehicle(
                    frame, main_sprite, MAIN_LANE_X, z1, 1.8, plate
                )
            if shake_at_seconds is not None and t >= float(shake_at_seconds):
                tau = t - float(shake_at_seconds)
                dx = 13.0 * math.sin(2.0 * math.pi * 2.4 * tau + 0.4)
                dy = 9.0 * math.cos(2.0 * math.pi * 2.1 * tau)
                m_shift = np.array(
                    [[1.0, 0.0, dx], [0.0, 1.0, dy]], dtype=np.float32
                )
                frame = cv2.warpAffine(
                    frame,
                    m_shift,
                    (WIDTH, HEIGHT),
                    flags=cv2.INTER_LINEAR,
                    borderMode=cv2.BORDER_REFLECT,
                )
            writer.write(frame)
    finally:
        writer.release()

    if not out_path.is_file() or out_path.stat().st_size == 0:
        raise RuntimeError(f"Video writer produced no output at {out_path}")

    return {
        "path": str(out_path.resolve()),
        "width": WIDTH,
        "height": HEIGHT,
        "fps": FPS,
        "frames": frame_count,
        "durationSeconds": round(frame_count / FPS, 3),
        "speedKmh": speed_kmh,
        "plate": plate,
        "secondVehicle": (
            {"speedKmh": float(second_speed_kmh), "plate": second_plate}
            if include_second
            else None
        ),
        "referenceDistanceMetres": ref_dist,
        "referencePoints": reference_points_px(),
        "hfovDeg": HFOV_DEG,
        "hCamMetres": H_CAM_M,
        "shakeAtSeconds": shake_at_seconds,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, help="Output MP4 path")
    parser.add_argument("--speed-kmh", type=float, default=78.0)
    parser.add_argument("--plate", default="MH12AB1234")
    parser.add_argument("--second-speed-kmh", type=float, default=52.0)
    parser.add_argument("--second-plate", default="KA05CD4821")
    parser.add_argument("--duration", type=float, default=None)
    parser.add_argument("--no-second", action="store_true")
    parser.add_argument("--shake-at", type=float, default=None)
    args = parser.parse_args()
    meta = generate_video(
        args.out,
        speed_kmh=args.speed_kmh,
        plate=args.plate,
        second_speed_kmh=args.second_speed_kmh,
        second_plate=args.second_plate,
        duration=args.duration,
        include_second=not args.no_second,
        shake_at_seconds=args.shake_at,
    )
    print(json.dumps(meta))


if __name__ == "__main__":
    main()
