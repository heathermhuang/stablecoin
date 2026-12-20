/**
 * Payments for stablecoin.io, backed by the self-hosted epusdt gateway on Render.
 *
 * Phase 0: an admin-only endpoint creates a test order, and /hooks/epusdt takes
 * the gateway's signed "paid" callback and records it in D1. Money never passes
 * through here: the payer sends tokens straight to the receiving wallet, and the
 * gateway watches the chain.
 *
 * Worker secrets: EPUSDT_URL, EPUSDT_PID, EPUSDT_SECRET, ADMIN_TOKEN.
 * D1 binding: DB (schema in migrations/).
 */

// The gateway refuses private callback URLs, so the callback always targets production.
const NOTIFY_URL = 'https://stablecoin.io/hooks/epusdt';
const TOKENS = ['usdt', 'usdc'];

const enc = new TextEncoder();
const text = (body, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/plain' } });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

// The string epusdt signs (src/util/sign/sign.go): drop `signature`, nulls and empty
// strings, print numbers as Go's FormatFloat(f, 'f', -1) does, sort the key=value
// pairs and join them with &. Go refuses any other type, so this does too.
export function canonical(params) {
  const pairs = [];
  for (const [k, v] of Object.entries(params)) {
    if (k === 'signature' || v === null) continue;
    let s;
    if (typeof v === 'string') s = v;
    else if (typeof v === 'number' && Number.isFinite(v) && !String(v).includes('e')) s = String(v);
    else throw new Error(`unsignable field: ${k}`);
    if (s !== '') pairs.push(`${k}=${s}`);
  }
  return pairs.sort().join('&');
}

export async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(mac)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function safeEqual(a, b) {
  const x = enc.encode(a), y = enc.encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

// POST /api/test-order with "Authorization: Bearer <ADMIN_TOKEN>"
// and {"amount":"1","token":"usdc","network":"base"}. Returns what to send, and where.
async function createTestOrder(request, env) {
  if (!safeEqual(request.headers.get('Authorization') || '', `Bearer ${env.ADMIN_TOKEN}`)) return text('unauthorized', 401);

  let input;
  try { input = await request.json(); } catch { return text('bad json', 400); }
  const amount = String(input?.amount ?? '');
  const token = String(input?.token ?? '').toLowerCase();
  const network = String(input?.network ?? '').toLowerCase();
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(amount)) return text('amount must be a USD figure like 1 or 12.50', 400);
  if (!TOKENS.includes(token)) return text('token must be usdt or usdc', 400);
  if (!/^[a-z0-9]{2,20}$/.test(network)) return text('network must be a gateway network id, e.g. base', 400);

  const orderId = crypto.randomUUID().replaceAll('-', ''); // 32 chars, the gateway's limit
  const params = {
    pid: env.EPUSDT_PID, order_id: orderId, currency: 'usd', amount, token, network,
    notify_url: NOTIFY_URL, callback_version: '2', name: 'stablecoin.io test payment',
  };
  params.signature = await hmacHex(env.EPUSDT_SECRET, canonical(params));

  const resp = await fetch(`${env.EPUSDT_URL}/payments/gmpay/v1/order/create-transaction`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const out = await resp.json().catch(() => null);
  const d = out?.data;
  if (!resp.ok || out?.status_code !== 200 || !d?.receive_address) {
    return json({ error: 'gateway refused the order', gateway: out }, 502);
  }

  await env.DB.prepare(
    `INSERT INTO orders (order_id, trade_id, amount, token, network, actual_amount, receive_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(orderId, d.trade_id, amount, token, network, String(d.actual_amount), d.receive_address, Date.now()).run();

  return json({
    order_id: orderId,
    send: `${d.actual_amount} ${d.token}`,
    network,
    to: d.receive_address,
    expires_at: new Date(d.expiration_time * 1000).toISOString(),
  });
}

// POST /hooks/epusdt: the gateway's "paid" callback. Reply "ok" only once the payment
// is verified and recorded. Any other reply makes the gateway retry.
async function handleCallback(request, env) {
  let body, expected;
  try {
    body = await request.json();
    expected = await hmacHex(env.EPUSDT_SECRET, canonical(body));
  } catch { return text('bad request', 400); }
  if (typeof body.signature !== 'string' || !safeEqual(body.signature, expected) || body.pid !== env.EPUSDT_PID) {
    return text('bad signature', 401);
  }

  const row = await env.DB.prepare('SELECT * FROM orders WHERE order_id = ?').bind(body.order_id).first();
  if (!row) return text('unknown order', 404);
  if (row.status === 'paid') return text('ok'); // a repeat delivery

  const matches = body.status === 2
    && body.trade_id === row.trade_id
    && String(body.token).toLowerCase() === row.token
    && body.network === row.network
    && String(body.actual_amount) === row.actual_amount
    && body.receive_address === row.receive_address;
  if (!matches) return text('payment does not match the order', 409);

  await env.DB.prepare(`UPDATE orders SET status = 'paid', tx_hash = ?, paid_at = ? WHERE order_id = ? AND status = 'pending'`)
    .bind(body.block_transaction_id, Date.now(), row.order_id).run();
  return text('ok');
}

// Returns a Response for payment routes, or null for any other path.
export async function handlePayments(request, env, path) {
  if (path !== '/api/test-order' && path !== '/hooks/epusdt') return null;
  if (request.method !== 'POST') return text('method not allowed', 405);
  if (!(env.DB && env.EPUSDT_URL && env.EPUSDT_PID && env.EPUSDT_SECRET && env.ADMIN_TOKEN)) {
    return text('payments not configured', 503);
  }
  return path === '/hooks/epusdt' ? handleCallback(request, env) : createTestOrder(request, env);
}
