# LaneLens

LaneLens is a camera/video-to-violation workflow built with React, Express/SQLite, and a
FastAPI/OpenCV/YOLO service. It is a review and record platform, not an authorized
government traffic-enforcement system.

## Product structure

The UI has three pages only:

- **MONITOR** — live browser camera or uploaded video, vehicle detection/tracking,
  plate localization and OCR, calibrated speed, applicable limit, current gate status,
  and recorded-video validation as an input panel.
- **VIOLATIONS** — pending evidence review, plate correction, speed verification,
  accept/reject, persistent internal violation records, and notification status.
- **SETTINGS** — cameras, road segments, limits, calibration guidance, service status,
  owner registration with OTP, fine rules, and integration boundaries.

A detection alone never creates a violation. A candidate requires a valid detection,
confident track, valid speed measurement, passed calibration, configured limit, evidence,
and a reviewable or verified registration number. Acceptance creates an **INTERNAL VIOLATION RECORD** only. An environment label does not establish legal authority; no official challan adapter is implemented. Fine amounts come only from
explicitly configured, legally sourced fine rules; unknown penalties remain
`NEEDS REVIEW`.

## What was preserved and changed

Preserved:

- React/Vite frontend, Express backend, SQLite database, FastAPI CV service.
- Browser camera preview, YOLO detection, IoU tracking, homography calibration,
  camera-motion invalidation, recorded-video validation, evidence storage, and review.
- Existing SQLite data through additive migrations.

Changed:

- Removed the legacy `/api/readings` arbitrary-speed/challan path and its unused UI.
- Removed unrouted duplicate pages and the fake-speed client service.
- Added authentication, reviewer/admin roles, session expiry, and audit logs.
- Added plate localization, crop enhancement, OCR adapter, and multi-frame consensus.
- Added calibrated speed to recorded-video processing with explicit speed gates.
- Added owner registration, hashed OTP verification, consent records, and masking.
- Added disabled-by-default government and SMS adapters.
- Consolidated video validation into Monitor and simplified navigation to three pages.

The CV service attempts PaddleOCR first, then EasyOCR. If neither is installed or
loadable, plate status is `UNREADABLE` / `NOT CONFIGURED`; the app never invents plate text.

## Local startup

Requirements:

- Node.js 22.9 or newer (for `--env-file-if-exists`)
- Python 3.10 or newer
- A local YOLO weight file at `computer-vision/yolo11n.pt`

Install:

```bash
npm install
python -m pip install -r computer-vision/requirements.txt
```

For plate OCR, install one supported backend (for example):

```bash
python -m pip install -r computer-vision/requirements-ocr.txt
```

If no OCR backend can be loaded, `/ocr-status` reports `NOT CONFIGURED` and plates are
marked `UNREADABLE`; no text is guessed.

If the YOLO weight is missing:

```bash
cd computer-vision
python -c "from ultralytics import YOLO; YOLO('yolo11n.pt')"
cd ..
```

Create a local `.env` file in the project root (never commit it) with at least:

```text
ADMIN_USERNAME=admin
ADMIN_PASSWORD=replace-with-a-strong-local-password
PII_ENCRYPTION_KEY=64-hex-characters
ASSET_LINK_SECRET=replace-with-a-long-random-secret
CORS_ORIGIN=http://localhost:5173
CV_SERVICE_URL=http://127.0.0.1:8000
```

Generate a PII key with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Run all three services:

```bash
npm run dev
```

`npm run dev` and `npm run server` load the root `.env` into the Node backend; Vite loads
the `VITE_*` values itself. Open `http://localhost:5173`. The Vite proxy sends `/api` to
`http://localhost:5000`, and the backend sends CV requests to `http://127.0.0.1:8000`.

Local sign-in credentials are the `ADMIN_USERNAME` and `ADMIN_PASSWORD` values from `.env`.
If no administrator is configured, the sign-in page displays a clear setup warning.

Run services separately if preferred:

```bash
npm run client
npm run server
npm run cv
```

Verification commands:

```bash
npm test
npm run build
python -m py_compile computer-vision/app.py
python -m unittest discover -s computer-vision/tests -p 'test_*.py' -v
```

## Calibration workflow

1. In Settings, create a camera with a name/location and a road segment.
2. Add a verified speed limit for the road/category.
3. In Monitor, select the camera, confirm the camera is stationary, and start it.
4. Capture a calibration frame, mark four road-surface corners in top-left,
   top-right, bottom-right, bottom-left order, and enter real measured coordinates.
5. Save calibration.
6. Run the independent calibration test with:
   - measured road distance,
   - elapsed time,
   - an independently measured reference speed from a separate calibrated device,
   - optionally a second elapsed-time reading.
7. Speed and violation generation remain disabled until the test passes. Camera
   movement, device changes, zoom changes, or reference-dimension changes invalidate
   calibration.

Distance and one elapsed time alone cannot prove timing correctness; the independent
reference speed is required.

## Recorded video workflow

Video validation is inside Monitor. Upload a genuine recorded clip, run validation,
confirm `STABLE`, then process the video job with that validation run selected. Speed
measurements are produced only when all gates are satisfied:

- active calibration with passed independent test,
- operator-confirmed stationary setup,
- completed stable validation of the exact same real recorded video and current calibration version,
- valid tracked displacement.

Video validation itself never creates violations.

## Owner registration and matching

Owner registration is an authorized owner-managed fallback, not official government
ownership verification:

- registration number, vehicle type, owner name, mobile, optional email;
- explicit authorization confirmation;
- hashed, expiring six-digit OTP;
- duplicate registration/mobile prevention;
- masked contact details in ordinary views;
- OTP-protected owner updates/removal.

No Aadhaar number, Aadhaar document, biometric data, or Aadhaar-linked phone lookup is
implemented. The government adapter reports `GOVERNMENT INTEGRATION NOT CONFIGURED` and its
lookup method throws a blocked-status error until a genuine authorized API contract,
endpoint, and credentials are supplied. No scraping or CAPTCHA/auth bypass is used.

## Statuses

The UI displays `WORKING`, `FAILED`, `NOT TESTED`, `BLOCKED`, and `NEEDS REVIEW`.
Reasons are shown for `FAILED` and `BLOCKED`. Synthetic automated camera-motion tests are
never shown as a real-camera pass. Real physical accuracy remains unvalidated.

## Environment variables

| Variable | Service | Purpose |
| --- | --- | --- |
| `PORT` | Backend | Express port, default `5000` |
| `DB_PATH` | Backend | Persistent SQLite path |
| `LANELENS_STORAGE_DIR` | Backend | Persistent evidence/video directory |
| `CV_SERVICE_URL` | Backend | Python CV base URL |
| `CORS_ORIGIN` | Backend | Exact comma-separated frontend origins |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | Backend | Bootstrap administrator credentials |
| `LANELENS_AUTH_DISABLED` | Backend | Only for automated tests/local trusted use |
| `SESSION_TTL_HOURS` | Backend | Session lifetime, default `12` |
| `PII_ENCRYPTION_KEY` | Backend | 64-hex AES key for owner contact details |
| `ASSET_LINK_SECRET` | Backend | HMAC secret for short-lived evidence/video links |
| `ASSET_LINK_TTL_SECONDS` | Backend | Evidence/video link lifetime, default `300` |
| `SMS_PROVIDER` | Backend | `webhook`, `console`, or `test` in automated tests |
| `SMS_WEBHOOK_URL` / `SMS_API_KEY` | Backend | Authorized SMS webhook configuration |
| `LANELENS_ALLOW_CONSOLE_SMS` | Backend | Explicit local-only console OTP mode |
| `GOVERNMENT_INTEGRATION_ENABLED` | Backend | Enables adapter only with real authorization |
| `GOVERNMENT_API_URL` / `GOVERNMENT_API_KEY` | Backend | Authorized government adapter endpoint/credentials |
| `GOVERNMENT_PROVIDER` | Backend | Display label for the authorized adapter |
| `LANELENS_ENABLE_NETWORK_CAMERAS` | Backend | Explicit opt-in for network camera access on an isolated trusted network |
| `LANELENS_YOLO_MODEL` | CV | YOLO weight path/name |
| `LANELENS_STORAGE_ROOT` | CV | Allowed video storage root |
| `LANELENS_CV_CORS_ORIGIN` | CV | Optional exact browser origins for direct CV access |
| `VITE_API_BASE` | Frontend build | Production API base, e.g. `https://api.example.com/api` |
| `VITE_BACKEND_URL` | Vite dev proxy | Backend origin, default `http://localhost:5000` |

`CORS_ORIGIN` is strict by default when supplied; omit only for local same-origin/proxy
development. Never use `LANELENS_AUTH_DISABLED` in production.

## Deployment

### Vercel browser CV prototype (no hosted backend required)

When deployed with `VITE_VERCEL_FRONTEND=true` and no API base, LaneLens opens a
functional browser-only monitoring workspace, not a placeholder. Upload a local
MP4/WebM stationary road-camera video, mark gate A and B across the same lane,
enter their independently measured real-world separation and a configured test
speed limit, then confirm calibration and Analyze. It processes the first 30
seconds at 5 samples/second using TensorFlow.js COCO-SSD (lite MobileNet vehicle
detection), locally associates tracks, interpolates line crossings in media
timestamps and estimates speed in km/h. A candidate is flagged only when a
sampling-based conservative estimate is above the configured limit. This is not
a statistically calibrated confidence interval or physical accuracy guarantee.

Tesseract.js tries OCR on lower/central vehicle crops. The operator must visually
confirm or correct the registration using the crop; unreadable plates never
produce a confirmed record. Reviewed overspeed records generate downloadable
prototype challan documents (HTML, printable to PDF) and JSON evidence. The app
does not upload videos/plates or perform real owner lookup, official issuance,
fine collection, or SMS. Records are in-memory per browser session. Model and OCR
assets download from their public distribution servers on first use; network
access and sufficient device compute are required. The browser implementation
is an alternative prototype, not a replacement for the preserved YOLO/FastAPI
pipeline. Camera motion must be manually excluded, and real-world speed/OCR
accuracy and cross-browser behavior remain unvalidated.

When the secured backend is available, set
`VITE_API_BASE=https://your-api.example/api` in Vercel and rebuild; set the
API's `CORS_ORIGIN` to the exact frontend origin.

**Use a persistent single-host deployment for the real application.**
The Express backend passes local video/output paths to FastAPI, so two isolated
serverless services cannot share files by default. The provided Docker Compose
configuration keeps both services on an internal network and mounts the same
persistent evidence volume at the same absolute path. It also persists SQLite.

1. Create a local `.env` from the example with an admin username, strong password,
   AES key, and unique asset signing secret. Never reuse credentials from shared archives.
2. Place an appropriately licensed YOLO weight at `models/yolo11n.pt`.
3. Run `docker compose up --build -d` on a persistent Docker host.
4. Use an HTTPS reverse proxy to expose the web service at port 5000; do not expose
   the CV worker directly. Configure appropriate upload and request time limits.
5. Verify `/api/health`, sign in, and check Settings > processing/model status.
   Install supported OCR dependencies in the CV image if OCR is needed.
6. Keep network camera access disabled unless the deployment is isolated from
   sensitive infrastructure. Configure authorized SMS only after validation.

Docker deployment files are supplied but the Docker image and real YOLO model
have not been tested in the audit environment. The full production release
requires a host, private camera network setup, TLS, real-device validation,
storage retention/backups and an authorized data handling policy.

## Known limits

`NOT VERIFIED`: physical homography accuracy, independent real-world speed accuracy,
real tracking under occlusion/crowds, real camera vibration/lighting/shadows, mobile rear
cameras, RTSP sources, production HTTPS/CORS/auth, real Indian plate OCR, and legal
enforcement authority. These require real-world tests and authorized integrations before
any production enforcement claim.

### Browser workflow — multiple clips and evidence
For a recording longer than 30 seconds, select an analysis start in seconds and
run the next 30-second window. Vehicle tracking and measured gate crossings
must occur within one window. Changing calibration or the analysis window
invalidates pending measurements, not previously generated prototype records.
The Monitoring and Challans tabs preserve the loaded video. Generated records
retain their own evidence images, original file name, calibration endpoints,
distance, direction, media time and travel time, independent of later clips.
Export JSON or the printable HTML before refreshing/closing the tab; there is
intentionally no persistent storage of identifiable footage or plate records
on the public demo. OCR can also inspect a second vehicle frame, but a human
must verify the registration from visible evidence.

### Device camera and demo delivery
- In the deployed browser workspace, select **Open camera** and allow video
  permission. LaneLens requests the rear camera where available (no audio).
  Record for 1–30 seconds and select **Stop & use recording**. The resulting
  local clip is loaded into the same analysis workflow as an uploaded file.
  Canceling, stopping, or leaving the camera releases its media tracks.
  If camera access is unavailable, use the device's camera app and upload the clip.
- Use **Number plate scan** for uncalibrated/handheld footage. This mode identifies
  tracked vehicles and tries OCR on their best crop. It does not estimate
  speed or generate a challan. Use **Speed + plate** only with a stationary camera
  and independently measured gate separation. Review and verify the plate before
  creating a prototype challan from an actual overspeed candidate.
- In **Challans**, simulate delivery to the local demo inbox, share a clearly
  marked demo copy through the device share menu (or copy to clipboard), or
  open an email draft. The user chooses the consenting recipient. No owner
  contact lookup, unattended external messages, government submission or actual
  delivery confirmation is attempted. Local records are discarded when the tab
  is refreshed or closed. Export evidence if needed.
