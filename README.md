# LaneLens

LaneLens finds vehicles, reads visible registration plates and estimates speed from a measured road reference. All records are for internal review. LaneLens does not issue official fines or query government ownership records.

## Choose the workspace

| Feature | [Browser edition](https://lanelens-nu.vercel.app) | Server edition |
|---|---|---|
| Input | Record or select a video, 30-second analysis window | Live webcam, recording, uploads and fixed camera setup |
| Vision | TensorFlow.js COCO-SSD and Tesseract.js in the tab | Python, OpenCV, YOLO11n and RapidOCR |
| Speed | Mark two gates across a lane and enter their measured separation | Measured road reference or previously validated camera calibration |
| Review | Visually confirm the plate and export a prototype document | Authenticated review, signed evidence links and SQLite records |
| Delivery | Simulated inbox and manual share | Verified owner, consent and a configured SMS provider required |

For handheld footage select **Number plate scan**. For **Speed + plate**, use a stationary camera. Mark two points across the lane at the first gate and two at the second. Confirm the real distance and speed limit. A vehicle must cross both gates. Browser records disappear on refresh, so export any required demonstration evidence first.

## Run the server edition

Use Node 24, Python 3.12, FFmpeg and a system font such as DejaVu Sans Bold for the video tests. From the project root on Linux or macOS, create an isolated environment and install the dependencies.

```sh
npm ci --ignore-scripts
python -m venv .venv
. .venv/bin/activate
python -m pip install torch==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r computer-vision/requirements.txt
cp .env.example .env
```

Use the matching PyTorch wheels for your platform. Place the [YOLO11n model](https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n.pt) in `computer-vision/yolo11n.pt`. The tested file has SHA-256 `0ebbc80d4a7680d14987a577cd21342b65ecfd94632bd9a8da63ae6417644ee1`. Check model licensing before distributing a product.

Set a private administrator password and independent random values for `PII_ENCRYPTION_KEY` and `ASSET_LINK_SECRET`. Run `openssl rand -hex 32` separately for each key. These values must stay outside Git. The administrator is created on the first startup. Changing the environment does not reset an existing account.

Run `npm run dev` and open [the local workspace](http://localhost:5173). Express listens on port 5000. The private CV service listens on port 8000. Under **Settings**, check CV, OCR, storage and the default limit. Under **Monitor**, choose **Upload video** to record or select a clip. The server receives the video and starts analysis immediately. Capture a frame, mark two measured points on the ground, enter their separation and re-run to estimate speed. **Fixed camera** supports a separate calibration and validation workflow.

## Verification

```sh
npm run build
npm run test:cv
npm test
```

The Node suite launches a real Python worker and uses isolated temporary SQLite and evidence directories. The generated road scenes have known speeds. They check the math and pipeline but cannot establish field accuracy. The notification tests use a local provider double.

## Hosting

The Vercel build prepares checksummed detector files and OCR assets on the same origin. Run `node scripts/vision-assets.mjs && VITE_VERCEL_FRONTEND=true npm run build` to reproduce it on a POSIX shell. Without `VITE_API_BASE`, this build uses only the browser edition.

For the full service, use a persistent Docker host. Set the secrets above, put the model in `models/yolo11n.pt`, and run `docker compose up --build -d`. Serve the loopback web port 5000 through HTTPS. Keep CV private, use one Express process for the SQLite volume, and back up both volumes and encryption keys. The web container also serves the compiled UI. For a separate frontend, set its `VITE_API_BASE` to your HTTPS API URL ending in `/api` and set the API's `CORS_ORIGIN` to the exact frontend origin before rebuilding.

SMS is off by default. Set an authorized provider on the server before onboarding real owners. A gateway acknowledgement does not confirm receipt. Test camera stability, speed against an independent reference and plate accuracy under actual site conditions before operational use.

See [the integration audit](AUDIT.md) for coverage and limitations.
