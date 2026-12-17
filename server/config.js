export const SERVER_CONFIG = {
  projectName: 'LaneLens – Vehicle Speed Monitoring System',
  port: Number(process.env.PORT) || 5000,
  mode: 'Demonstration mode',
  speedThresholdKmh: process.env.SPEED_THRESHOLD_KMH
    ? Number(process.env.SPEED_THRESHOLD_KMH)
    : null,
  speedUnit: 'km/h',
};
