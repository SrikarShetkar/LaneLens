# LaneLens engineering review — 22 December 2026

Scope: inspected the teammate-supplied source archive and retained React/Vite,
Express/SQLite, optional explicit PostgreSQL calibration storage and FastAPI/OpenCV.
Runtime database, real footage, evidence crops, weights, .env, dependency cache,
and Git object history were excluded. Review is not a security certification.

## Fixes

| Priority | Finding | Change |
| --- | --- | --- |
| P0 | Archived .env and vehicle media risk accidental publication | Export source only; ignore runtime and model files |
| P0 | An environment string could label a local record an official challan | Always use internal record; government adapter stays disabled |
| P0 | Another video or older calibration could unlock speed generation | Match file SHA-256, real footage class, camera, calibration version and dimensions |
| P0 | Invalid calibration or motion could leak speed data | Require explicit VALID state, suppress ungated measurement |
| P0 | Production auth-disable switch and unlimited login attempts | Refuse production startup with disabled auth; bound login attempts |
| P1 | Unconfigured SMS could leave duplicate-blocked pending owner records | Fail closed before insert; remove pending registration after failed first delivery; cooldown on resend |
| P1 | RTSP probing was automatically available and could run indefinitely | Explicit trusted-network opt-in and probe timeout |
| P1 | Completed processing jobs could be rerun and destroy linked detections | Reject completed jobs; conditional atomic processing claim |
| P1 | Invalid/future limits and mislabeled speed categories | Validate end dates, normalize times and category; default must have effective date and source |
| P1 | Async Express errors could escape request handlers | Upgrade to Express 5; JSON error responses and no-store headers |
| P1 | CV output path could escape the storage root | Restrict both input and output paths, provide default storage root |
| P1 | Separate cloud hosts could not access the same video path; Vercel is not a persistent worker | Docker Compose shared storage and persistent DB; frontend-only Vercel preview explicitly reports missing backend |
| P2 | Optional PaddleOCR forced into base Python install | Separate OCR extras from base dependency set |
| P2 | FFmpeg binary download is fragile in build pipelines | Use configured/system FFmpeg fallback |

## Verified on a clean synthetic database
- Node 24: 19 automated tests passed (includes mock CV HTTP responses).
- Python 3.12: 8 OpenCV synthetic motion tests passed, app syntax compilation passed.
- Vite production build passed.
- No original media or original credentials used.

## Remaining work / release blockers
- Obtain a persistent Docker host, licensed YOLO weights, and a validated OCR engine.
- Test actual camera and video inference, physical homography and timing accuracy,
  video upload/preview with real codecs, GPU/CPU performance, and the isolated RTSP network.
- Validate optional PostgreSQL calibration integration against a real database.
- Configure HTTPS, credential rotation, secure camera access, retention/deletion policy,
  storage quota and backups, persistent job queue/recovery, and production monitoring.
- Test real authorized SMS and government integration only if authorized. Official
  challan issuance is not supported. Internal evidence review is not legal enforcement.
- Evaluate dependency advisories and model/dataset licensing independently.
- Docker deployment files provided but no Docker engine available in audit environment.


## Browser CV follow-up

Replaced the static Vercel deployment notice with a browser-local recorded-video workflow:
COCO-SSD detection, conservative two-gate speed calculation, Tesseract.js registration
OCR candidates, manual registration review, and downloadable prototype challan documents
plus evidence JSON. Preserved the full backend implementation. Added four algorithm tests
(gate intersection, speed/threshold, incomplete tracks, and review gating).

Limits: first 30 seconds at 5 Hz; stationary single-lane clips; operator-measured calibration;
heuristic vehicle crop OCR (not a dedicated plate detector); client-local ephemeral state;
model downloads require internet. No automatic official challans or owner-contact lookup.
The browser runtime requires real-video and physical accuracy acceptance testing.

### Browser workflow completion
- Preserved the loaded video and analysis when switching to generated records.
- Retained record-specific evidence and calibration metadata when replacing clips.
- Added selectable 30-second analysis windows for longer recordings, reset stale
  analysis when calibration changes, and rejected gate re-crossings/invalid geometry.
- Improved alternate frame and single-line OCR attempts; manual verification
  remains mandatory. Exports are internal prototype documents only.
- A deterministic Chromium integration test used a synthetic WebM and controlled
  inference outputs to exercise actual video decoding, gate tracking, a 54 km/h
  estimate, plate confirmation, HTML/JSON downloads, navigation and evidence
  retention. This checks workflow, not field accuracy.
- Real browser inference checks: COCO-SSD detected a vehicle in an existing
  supplied evidence frame; Tesseract recognized the clearly printed fictional
  plate `ZZ99AA1234` at 80% reported confidence in a synthetic image. These are
  isolated positive smoke checks, not a benchmark or proof of accuracy on roads.
- Final regression: 25/25 Node tests passed, Vite production build passed, and
  the deterministic Chromium workflow test passed after the OCR improvements.

### Camera and demo delivery extension
- Implemented permission-based camera preview and actual MediaRecorder capture,
  audio disabled, auto-stop at 30 seconds, track cleanup and WebM duration repair.
- Added separate OCR-only mode for moving or uncalibrated cameras; no speed
  measurement or challan is available in that mode. Speed mode still requires
  explicit physical gate calibration and human plate confirmation.
- Added in-browser simulated inbox, Web Share/clipboard and email draft for
  prototype copies. No real owner lookup or delivery is claimed.
- Chromium exercised actual getUserMedia/MediaRecorder with a browser fake camera,
  producing a seekable 3.13-second recording. The deterministic smoke test
  stubbed detector/OCR outputs, then tested the plate scan, calibrated speed,
  confirmation, share payload and JSON export. Physical-camera compatibility,
  field OCR/speed accuracy and OS share targets still need actual-device tests.
