export const VALIDATION_FEATURES = [
  {
    key: 'browser_camera_access',
    title: 'Browser camera access',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT APPLICABLE',
    procedure:
      '1. Open the app on localhost or HTTPS.\n2. Create a Webcam camera in Settings.\n3. Select it in Monitor.\n4. Click Start Camera and allow permission.\n5. Click Stop Camera.\n6. Start it again and verify only one stream is active.',
    expectedResult:
      'The actual camera preview appears, permission errors are clear, stopping releases the tracks, and restarting creates one stream.',
  },
  {
    key: 'mobile_rear_camera',
    title: 'Mobile rear-camera access',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Deploy the frontend over HTTPS.\n2. Open it on Android Chrome and iPhone Safari.\n3. Create/select a Webcam camera.\n4. Start the camera and confirm the rear camera is preferred.\n5. Switch cameras where supported.\n6. Rotate the device and verify responsive preview.',
    expectedResult:
      'The rear camera is preferred, controls remain usable, camera switching works where supported, and no device-specific crash occurs.',
  },
  {
    key: 'vehicle_detection',
    title: 'Real vehicle detection',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Start the backend and YOLO service.\n2. Start a stationary browser camera.\n3. Point it at a real car, motorcycle, bus, and truck.\n4. Observe the detection overlay and live event table.',
    expectedResult:
      'Only actual detected vehicles are shown with real bounding boxes, labels, confidence, and no fabricated vehicle.',
  },
  {
    key: 'stable_tracking',
    title: 'Stable vehicle tracking',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Start the camera with a clear view of one vehicle.\n2. Let the vehicle cross the frame.\n3. Record each tracking ID shown in the overlay.\n4. Repeat with two vehicles crossing close to one another.',
    expectedResult:
      'The same vehicle retains the same tracking ID while visible, IDs do not jump randomly, and no duplicate candidate is created.',
  },
  {
    key: 'camera_calibration',
    title: 'Fixed-camera homography calibration',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Mount the camera on a fixed setup.\n2. Capture a live road frame.\n3. Mark four convex road-surface corners in order.\n4. Enter independently measured X/Y coordinates in metres.\n5. Save calibration.\n6. Run the independent calibration test.',
    expectedResult:
      'A valid homography is saved for the exact camera signature, the test result is displayed, and speed remains disabled until the test passes.',
  },
  {
    key: 'speed_estimation',
    title: 'Independently validated speed estimation',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Mark a known road distance with a tape measure.\n2. Calibrate and pass the calibration test.\n3. Drive or move a reference vehicle across the measured distance.\n4. Independently time the crossing with a stopwatch or certified timing device.\n5. Compare the independently calculated speed with LaneLens.',
    expectedResult:
      'LaneLens reports a speed within the agreed tolerance of the independent measurement. No speed is shown if tracking or calibration is unreliable.',
  },
  {
    key: 'camera_movement_detection',
    title: 'Camera movement detection',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      'REAL RECORDED-CAMERA TEST — NOT YET PERFORMED\n\n1. Record a fixed-camera clip with the camera completely stationary.\n2. Record a clip with a vehicle moving through the frame.\n3. Record a clip with pedestrians moving through the frame.\n4. Record a clip with lighting changes.\n5. Record a clip with shadows moving across the road.\n6. Record a clip with small camera vibration.\n7. Record a clip with a deliberate camera shift.\n8. Record a clip where the camera is shifted and returned to its original position.\n9. Run the same footage through LaneLens and record the motion status for every segment.\n10. When movement is detected, verify calibration is invalidated, speed is disabled, no violation/challan is created, and the UI says CAMERA MOVEMENT DETECTED.\n11. Restore the camera and verify the previous calibration remains unavailable; recalibrate and explicitly pass validation before resuming.',
    expectedResult:
      'Stationary, vehicle-only, pedestrian-only, lighting-change, shadow-change, and small-vibration footage do not trigger camera movement. A deliberate shift triggers movement, invalidates calibration, disables speed and challan generation, and requires explicit recalibration. Returning the camera to the original position does not restore the old calibration.',
    initialTestStatus: 'NOT TESTED',
    initialTestType: 'SYNTHETIC TESTS RUN — REAL CAMERA TEST NOT PERFORMED',
    initialTestedBy: 'Automated synthetic test suite',
    initialEvidence: 'python -m unittest discover -s computer-vision/tests -p test_*.py (synthetic only)',
  },
  {
    key: 'evidence_capture',
    title: 'Evidence capture',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'EXTERNALLY UNVERIFIED',
    procedure:
      '1. Create a real calibrated overspeed candidate.\n2. Open Violations.\n3. Open the violation record.\n4. Verify frame, vehicle, and plate evidence images.',
    expectedResult:
      'Evidence paths resolve to real captured images associated with the correct violation and camera.',
  },
  {
    key: 'reviewer_workflow',
    title: 'Reviewer workflow',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT APPLICABLE',
    procedure:
      '1. Run npm test.\n2. Verify approval creates one internal violation record.\n3. Repeat approval and verify the same challan ID.\n4. Reject a violation.\n5. Try to approve the rejected violation.',
    expectedResult:
      'The automated test passes, approval is idempotent, rejection is final, and a rejected violation cannot be approved.',
    initialTestStatus: 'PASSED',
    initialTestType: 'AUTOMATED',
    initialTestedBy: 'Automated backend test',
    initialEvidence: 'npm test - server/tests/operations.test.js',
  },
  {
    key: 'ocr_plate_recognition',
    title: 'PaddleOCR plate recognition',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Configure the OCR confidence threshold.\n2. Process real Indian plates in daylight, night, angle, and low-quality conditions.\n3. Compare OCR output with visual verification.',
    expectedResult:
      'A valid plate meeting the threshold is accepted; low-confidence or invalid plates remain Plate Verification Required.',
  },
  {
    key: 'rtsp_ip_camera',
    title: 'RTSP/IP camera integration',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Configure an authorized RTSP or IP source URI.\n2. Run the backend connection test.\n3. Open the stream endpoint.\n4. Disconnect and reconnect the source.',
    expectedResult:
      'The source reaches Active, frames are delivered, errors are clear, and disconnect/reconnect is handled without leaking FFmpeg processes.',
  },
  {
    key: 'production_infrastructure',
    title: 'Production frontend/backend/CV deployment',
    implementationStatus: 'CONFIGURATION REQUIRED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Deploy frontend, Node backend, and Python CV service separately.\n2. Set VITE_API_BASE, CV_SERVICE_URL, CORS_ORIGIN, DB_PATH, and storage paths.\n3. Enable HTTPS.\n4. Test camera access, API calls, evidence, calibration, and CV processing from a separate device.',
    expectedResult:
      'The three services communicate over HTTPS, camera access works from a separate device, and persistent database/storage survives restart.',
  },
  {
    key: 'plate_ocr_pipeline',
    title: 'Number-plate detection and OCR consensus',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Install a supported OCR backend.\n2. Capture real Indian plates in daylight, night, angle, and poor-quality conditions.\n3. Compare recognized text with visual verification.\n4. Confirm unreadable plates are marked UNREADABLE or NEEDS REVIEW.\n5. Confirm reviewer corrections are audited.',
    expectedResult:
      'Plate crops and OCR confidence are stored, multi-frame agreement is shown, and no characters are guessed or silently corrected.',
  },
  {
    key: 'owner_registration_otp',
    title: 'Owner registration, consent and OTP verification',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Configure PII encryption and an SMS provider.\n2. Register an authorized owner with explicit consent.\n3. Verify the mobile number with a hashed, expiring OTP.\n4. Confirm duplicate vehicles and mobile numbers are rejected.\n5. Confirm ordinary views mask personal contact details.',
    expectedResult:
      'Only OTP-verified, consented registrations are eligible for owner matching. No plaintext OTP is stored and no personal contact detail is exposed in ordinary views.',
  },
  {
    key: 'notification_delivery',
    title: 'Owner notification adapter',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Configure an authorized SMS provider.\n2. Accept a violation with a verified owner match.\n3. Send one notification and inspect the delivery status.\n4. Repeat the request and confirm duplicate prevention.\n5. Simulate a provider failure and confirm no false success is shown.',
    expectedResult:
      'Notifications are sent only to verified owners, duplicate sends are blocked, and delivery status reflects the provider response.',
  },
  {
    key: 'access_control',
    title: 'Authentication and reviewer role permissions',
    implementationStatus: 'IMPLEMENTED',
    externalStatus: 'NOT APPLICABLE',
    procedure:
      '1. Configure ADMIN_USERNAME and ADMIN_PASSWORD.\n2. Sign in and confirm session creation.\n3. Attempt reviewer-only actions with an insufficient role.\n4. Confirm audit entries are written.\n5. Restart the backend and confirm sessions expire as configured.',
    expectedResult:
      'Mutating and review endpoints require authenticated roles, actions are auditable, and no credentials or tokens appear in frontend logs.',
  },
  {
    key: 'government_integration',
    title: 'Government traffic-enforcement integration',
    implementationStatus: 'NOT IMPLEMENTED',
    externalStatus: 'NOT CONFIGURED',
    procedure:
      '1. Obtain written authorization and an official sandbox/API contract.\n2. Configure approved credentials in the server environment.\n3. Submit a test enforcement record.\n4. Verify official response and audit logging.',
    expectedResult:
      'Only an authorized government integration can be marked verified. LaneLens does not claim legal enforcement capability without it.',
  },
];
