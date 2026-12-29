# LaneLens integration audit · 29 December 2026

The teammate archive was integrated with the camera recording and browser processing branch. The older simulator is available in Git history. The supplied database, private settings, evidence, uploaded clips, weights, dependencies and build output were excluded.

| Area | Findings and changes |
|---|---|
| Camera | Fixed a stream that remained active after switching input modes. Late camera requests now release their tracks. Added device recording to the server upload screen. |
| Calibration | Clear measurements when changing source. Allow re-analysis from a saved preview and explicit removal of old reference points. Restored the fixed-camera setup and calibration screens. |
| Video timing | A variable-rate webcam clip decoded to fewer frames than nominal FPS suggested. The main analysis pipeline now uses presentation timestamps and withholds speeds for invalid timing. |
| Review | Pass the signed-in role to the screens. Keep signed links read-only, recover interrupted jobs and use system FFmpeg when the packaged executable is absent. |
| Operations | Preserve login throttling, production authentication and restricted network-camera access. Refuse new owner registrations if no SMS provider can handle them. |
| Browser | Serve OCR and detector assets locally from the deployment. Move results into labeled rows on small screens. The operator confirms plates and enters the actual distance. |
| Test infrastructure | Close multipart uploads and terminate the Python subprocess on Linux as well as Windows. |

## Tests and scope

- Chromium at 390 CSS pixels with simulated camera input covered recording, upload, plate scan and the authenticated monitor, settings, fixed camera and violations pages. The browser read MH12AB1234 on the test plate. Another track required manual review.
- The controlled pipeline exercises 45 and 78 km/h with a 60 km/h limit, missing scale, camera movement, invalid input, review decisions, signed links, role checks, owner OTP and mock notifications.
- Physical camera accuracy, RTSP hardware, real SMS receipts, container deployment and official government integrations have no field verification. The public browser workflow has no shared database, owner lookup or automatic SMS.
