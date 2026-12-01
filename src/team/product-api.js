// product-api.js — How the Limova api is spoken (DEL-2348).
//
// The device protocol on the socket comes from Limova Team's devices
// (docs/desktop-device-protocol.md, docs/browser-device-protocol.md in team-backend).
// The Limova api's REST routes around it are at the root, take camelCase bodies and
// wrap every answer in `{statusCode, message, data}`. Pairing takes only the code, the
// verifier, the app version and the machine id: the name and the platform come from the
// pairing code the person approved on the site. Every REST call of the engine goes
// through here.

// {api}{path}, e.g. https://api.new.limova.ai/devices/pair.
// Every call to the Limova api gives up after this long (pairing, owner, disconnect).
export const NETWORK_TIMEOUT_MS = 10_000;

export function apiUrl(env, path) {
  return `${env.api}${path}`;
}

// The device socket: https -> wss, and http -> ws for a local build's api.
export function socketUrl(env) {
  const base = env.api.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:');
  return `${base}/devices/me/socket`;
}

// The body that redeems a pairing code.
export function pairRequestBody({ code, verifier, machineId, appVersion }) {
  return { code, codeVerifier: verifier, ...(appVersion ? { appVersion } : {}), machineId };
}

// The payload of an answer, from its `data`.
export function readPayload(body) {
  return body && typeof body === 'object' && body.data && typeof body.data === 'object' ? body.data : null;
}

// {device_id, device_token} from the pairing answer.
export function readPairAnswer(body) {
  const payload = readPayload(body);
  return { device_id: String(payload?.device?.id || ''), device_token: payload?.deviceToken };
}

// {email, name} of the device's owner, from GET /devices/me.
export function readOwnerAnswer(body) {
  const user = readPayload(body)?.user;
  const email = typeof user?.email === 'string' ? user.email.slice(0, 200) : null;
  const parts = [user?.firstName, user?.lastName].filter(part => typeof part === 'string' && part.trim());
  return { email, name: parts.length ? parts.join(' ').slice(0, 120) : null };
}
