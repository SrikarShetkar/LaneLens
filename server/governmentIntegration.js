const GOVERNMENT_ADAPTER_DISABLED_REASON =
  'No authorized government API contract, endpoint, or credentials have been supplied.';

export function governmentIntegrationStatus() {
  const enabled = process.env.GOVERNMENT_INTEGRATION_ENABLED === 'true';
  const credentialsDetected = Boolean(
    enabled && process.env.GOVERNMENT_API_URL && process.env.GOVERNMENT_API_KEY
  );
  return {
    provider: process.env.GOVERNMENT_PROVIDER || 'VAHAN/SARATHI ADAPTER',
    status: 'GOVERNMENT INTEGRATION NOT CONFIGURED',
    enabled: false,
    configured: false,
    reason: credentialsDetected
      ? 'Credentials were detected, but no authorized government API contract or adapter is implemented.'
      : GOVERNMENT_ADAPTER_DISABLED_REASON,
    capabilities: [],
    prohibited: [
      'No website scraping',
      'No authentication or CAPTCHA bypass',
      'No Aadhaar lookup',
      'No biometric or Aadhaar document storage',
    ],
  };
}

export async function lookupGovernmentOwner() {
  const error = new Error(GOVERNMENT_ADAPTER_DISABLED_REASON);
  error.code = 'GOVERNMENT_INTEGRATION_DISABLED';
  error.status = 503;
  throw error;
}
