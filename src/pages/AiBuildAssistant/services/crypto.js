import md5 from 'js-md5';

// 纯 JS SHA-1 实现，用于 HTTP 环境（crypto.subtle 只在 HTTPS/localhost 可用）
function sha1Fallback(str) {
  const data = Array.from(new TextEncoder().encode(str));
  const bitLen = data.length * 8;
  data.push(0x80);
  while (data.length % 64 !== 56) data.push(0);
  data.push(0, 0, 0, 0, (bitLen >>> 24) & 0xff, (bitLen >>> 16) & 0xff, (bitLen >>> 8) & 0xff, bitLen & 0xff);

  function rotL(n, s) {
    return (n << s) | (n >>> (32 - s));
  }
  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  for (let bi = 0; bi < data.length; bi += 64) {
    const w = new Array(80);
    for (let j = 0; j < 16; j++)
      w[j] =
        (data[bi + j * 4] << 24) | (data[bi + j * 4 + 1] << 16) | (data[bi + j * 4 + 2] << 8) | data[bi + j * 4 + 3];
    for (let j = 16; j < 80; j++) w[j] = rotL(w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16], 1);

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let j = 0; j < 80; j++) {
      let f;
      let k;
      if (j < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (j < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (j < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const t = (rotL(a, 5) + f + e + k + w[j]) | 0;
      e = d;
      d = c;
      c = rotL(b, 30);
      b = a;
      a = t;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }
  return [h0, h1, h2, h3, h4].map((n) => `0000000${(n >>> 0).toString(16)}`.slice(-8)).join('');
}

async function sha1Hex(str) {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(str));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return sha1Fallback(str);
}

async function hmacSha256Hex(secret, message) {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('当前环境不支持云商 HmacSHA256 鉴权计算');
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function buildSortedQueryValueString(params = {}) {
  return Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, value]) => String(value))
    .join('');
}

export async function generateChecksum(appSecret, bodyStr) {
  const time = Math.floor(Date.now() / 1000);
  const bodyMd5 = md5(bodyStr);
  const checksum = await sha1Hex(appSecret + bodyMd5 + time);
  return { time, checksum };
}

export async function generateYsAuthHeaders(appKey, appSecret, params = {}, bodyStr = '') {
  const time = String(Date.now());
  const requestQuery = buildSortedQueryValueString(params);
  const signature = await hmacSha256Hex(appSecret, `${time}${requestQuery}${bodyStr}`);
  return {
    'X-YS-APIKEY': appKey,
    'X-YS-TIME': time,
    'X-YS-SIGNATURE': signature,
  };
}
