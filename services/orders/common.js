// Logging, configuration and metrics helpers.
import { setTimeout as sleep } from 'node:timers/promises';
import client from 'prom-client';

export { sleep };
export const register = client.register;
client.collectDefaultMetrics();

const requests = new client.Counter({
  name: 'http_requests_total',
  help: 'HTTP requests handled.',
  labelNames: ['method', 'route', 'status'],
});
const duration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration.',
  labelNames: ['method', 'route'],
});

export function log(level, msg, extra = {}) {
  console.log(JSON.stringify({ time: new Date().toISOString(), level, service: 'orders', msg, ...extra }));
}

export function mustEnv(name) {
  const value = process.env[name];
  if (!value) {
    log('error', 'missing environment variable', { name });
    process.exit(1);
  }
  return value;
}

// Express middleware: counts, times and logs each request, except probes.
export function observe(req, res, next) {
  if (['/healthz', '/readyz', '/metrics'].includes(req.path)) return next();
  const start = performance.now();
  res.on('finish', () => {
    const ms = performance.now() - start;
    const route = req.route?.path ?? 'unmatched';
    requests.inc({ method: req.method, route, status: res.statusCode });
    duration.observe({ method: req.method, route }, ms / 1000);
    log('info', 'request', { method: req.method, path: req.path, status: res.statusCode, ms: Math.round(ms) });
  });
  next();
}
