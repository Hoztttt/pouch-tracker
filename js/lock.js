// Locks the logs with a password before they leave the device, using the browser's own encryption.
// The file on GitHub can be read by anyone, so it only ever holds the locked version.

const ITERATIONS = 1_000_000; // makes every password guess slow
const MOST_ITERATIONS = 10_000_000;

export function toBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text) {
  return Uint8Array.from(atob(text.replace(/\s/g, '')), (c) => c.charCodeAt(0));
}

function open(file) {
  const { salt, iterations, iv, data } = JSON.parse(file);
  if (![salt, iv, data].every((v) => typeof v === 'string') || !(iterations > 0 && iterations <= MOST_ITERATIONS)) throw new Error('Not a locked file');
  return { salt, iterations, iv, data };
}

// Turns a password into a key. An existing file says which salt it was locked with,
// so the same password gives the same key on every device.
export async function makeLock(password, file = null) {
  const { salt, iterations } = file === null
    ? { salt: toBase64(crypto.getRandomValues(new Uint8Array(16))), iterations: ITERATIONS }
    : open(file);
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromBase64(salt), iterations }, base, 256);
  return { key: toBase64(new Uint8Array(bits)), salt, iterations };
}

const aesKey = (lock) => crypto.subtle.importKey('raw', fromBase64(lock.key), 'AES-GCM', false, ['encrypt', 'decrypt']);

export async function lockText(lock, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(lock), new TextEncoder().encode(text));
  const { salt, iterations } = lock;
  return `${JSON.stringify({ version: 1, salt, iterations, iv: toBase64(iv), data: toBase64(new Uint8Array(data)) })}\n`;
}

// Gives null when the password is wrong. Throws when the file is not one of ours.
export async function unlockText(lock, file) {
  const { salt, iv, data } = open(file);
  if (salt !== lock.salt) return null;
  try {
    const text = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, await aesKey(lock), fromBase64(data));
    return new TextDecoder().decode(text);
  } catch {
    return null;
  }
}
