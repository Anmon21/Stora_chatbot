import pino from 'pino';

/** Phone numbers: keep last 2 digits only. */
export function maskPhone(s: string): string {
  return s.replace(/(?<!\d)(?:\+?976[\s-]?)?\d{4}[\s-]?(\d{2})(\d{2})(?!\d)/g, '••••••$2');
}

export function createLogger(level = 'info') {
  return pino({
    level,
    redact: {
      paths: [
        '*.access_token', '*.refresh_token', '*.application_token', '*.client_secret',
        '*.token', '*.authorization', 'req.headers.authorization',
        'access_token', 'refresh_token', 'application_token',
      ],
      censor: '[redacted]',
    },
    formatters: {
      log: (o) => JSON.parse(maskPhone(JSON.stringify(o))),
    },
  });
}
export type Logger = ReturnType<typeof createLogger>;
