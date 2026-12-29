#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
# Isolate PyTorch from the small runtime. Only the ONNX graph is deployed.
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
python -m venv "$scratch/export"
py="$scratch/export/bin/python"
"$py" -m pip install --index-url https://download.pytorch.org/whl/cpu torch==2.7.1 torchvision==0.22.1
"$py" -m pip install numpy==2.2.5 ultralytics==8.3.127 onnx==1.17.0 opencv-python==4.11.0.86
"$py" -m pip uninstall -y opencv-python
"$py" -m pip install opencv-python-headless==4.11.0.86
curl -fLsS --retry 3 https://github.com/ultralytics/assets/releases/download/v8.3.0/yolo11n.pt -o "$scratch/yolo11n.pt"
echo "0ebbc80d4a7680d14987a577cd21342b65ecfd94632bd9a8da63ae6417644ee1  $scratch/yolo11n.pt" | sha256sum -c -
OMP_NUM_THREADS=1 "$py" - "$scratch/yolo11n.pt" <<'PY'
import sys
from ultralytics import YOLO
YOLO(sys.argv[1]).export(format="onnx", imgsz=(384,640), opset=17, simplify=False, dynamic=False)
PY
mv "$scratch/yolo11n.onnx" .
python -m pip install -r requirements-prototype.txt
python -c 'import prototype as p; p.load_detector(); p.load_reader()'
