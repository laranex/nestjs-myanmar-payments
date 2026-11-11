import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';

import { Amount, ConfigurationError, FormPayment } from '@laranex/myanmar-payments';
import {
  Injectable,
  Module,
  type MiddlewareConsumer,
  type NestModule,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEFAULT_FORM_PATH, MyanmarPaymentsModule, MyanmarPaymentsService } from '../src/index.js';
import { FormLinkCipher } from '../src/form-link.js';
import { defaultNonce } from '../src/form-payment.controller.js';
import { ADAPTERS, createApp, ENV } from './helpers.js';

const form = new FormPayment({
  orderId: 'ORD-1',
  action: 'https://testsecureacceptance.cybersource.com/pay',
  fields: [
    { name: 'amount', value: '10.50' },
    { name: 'signature', value: 'a+b/c=' },
  ],
});

function payloadOf(url: string): string {
  return new URL(url, 'https://example.test').searchParams.get('payload') ?? '';
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(ADAPTERS)('form route on %s', (adapter) => {
  let app: INestApplication;
  let payments: MyanmarPaymentsService;

  beforeAll(async () => {
    app = await createApp({ adapter, imports: [MyanmarPaymentsModule.forRoot({ env: ENV })] });
    payments = app.get(MyanmarPaymentsService);
  });
  afterAll(async () => {
    await app.close();
  });

  it('serves an auto-submitting page for a signed link', async () => {
    const url = payments.autoSubmitUrl(form);
    expect(url).toMatch(/^https:\/\/shop\.test\/myanmar-payments\/form\?payload=[\w-]+$/);

    const response = await request(app.getHttpServer()).get(url.replace('https://shop.test', ''));
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/html/);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('strict-origin');
    expect(response.text).toBe(form.toHtml());
    expect(response.text).toContain('action="https://testsecureacceptance.cybersource.com/pay"');
  });

  it('answers 410 to a tampered link', async () => {
    const payload = payloadOf(payments.autoSubmitUrl(form));
    const tampered = `${payload.slice(0, 20)}${payload[20] === 'A' ? 'B' : 'A'}${payload.slice(21)}`;
    const response = await request(app.getHttpServer()).get(
      `/${DEFAULT_FORM_PATH}?payload=${tampered}`,
    );
    expect(response.status).toBe(410);
    expect(response.body.message).toBe('This payment link is invalid or has expired.');
  });

  it('answers 410 to an expired link', async () => {
    const payload = payloadOf(payments.autoSubmitUrl(form));
    const later = Date.now() + (Number(ENV.MYANMAR_PAYMENTS_FORM_TTL_MINUTES) * 60 + 5) * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
    const response = await request(app.getHttpServer()).get(
      `/${DEFAULT_FORM_PATH}?payload=${payload}`,
    );
    expect(response.status).toBe(410);
  });

  it.each(['', '?payload=', '?payload=a&payload=b', '?payload=short'])(
    'answers 410 to %j',
    async (query) => {
      const response = await request(app.getHttpServer()).get(`/${DEFAULT_FORM_PATH}${query}`);
      expect(response.status).toBe(410);
    },
  );
});

/** Lets a request through only with an `x-allowed: yes` header. */
@Injectable()
class HeaderGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<{ headers: Record<string, unknown> }>();
    return req.headers['x-allowed'] === 'yes';
  }
}

describe('form route options', () => {
  it.each(ADAPTERS)('applies guards to the route on %s', async (adapter) => {
    for (const guard of [HeaderGuard, new HeaderGuard()]) {
      const app = await createApp({
        adapter,
        imports: [MyanmarPaymentsModule.forRoot({ env: ENV, formRoute: { guards: [guard] } })],
      });
      try {
        const url = app.get(MyanmarPaymentsService).autoSubmitUrl(form);
        const path = url.replace('https://shop.test', '');
        expect((await request(app.getHttpServer()).get(path)).status).toBe(403);
        const allowed = await request(app.getHttpServer()).get(path).set('x-allowed', 'yes');
        expect(allowed.status).toBe(200);
        expect(allowed.text).toBe(form.toHtml());
      } finally {
        await app.close();
      }
    }
  });

  it('follows the global prefix and a custom path', async () => {
    const app = await createApp({
      adapter: 'fastify',
      globalPrefix: '/api/',
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV, formRoute: { path: '/pay/form' } })],
    });
    try {
      const url = app.get(MyanmarPaymentsService).autoSubmitUrl(form);
      expect(url).toMatch(/^https:\/\/shop\.test\/api\/pay\/form\?payload=/);
      const response = await request(app.getHttpServer()).get(url.replace('https://shop.test', ''));
      expect(response.status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('takes the secret, lifetime and base URL from the options', async () => {
    const app = await createApp({
      adapter: 'express',
      imports: [
        MyanmarPaymentsModule.forRootAsync({
          useFactory: () => ({
            env: {},
            formLink: {
              secret: new Uint8Array(32).fill(7),
              ttlMinutes: 1,
              baseUrl: 'https://pay.example.com/',
            },
          }),
        }),
      ],
    });
    try {
      const payments = app.get(MyanmarPaymentsService);
      const url = payments.autoSubmitUrl(form);
      expect(url).toMatch(/^https:\/\/pay\.example\.com\/myanmar-payments\/form\?payload=/);
      const payload = payloadOf(url);
      expect(payments.resolveFormPayment(payload)).toEqual(form);

      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      expect(payments.resolveFormPayment(payload)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('falls back to APP_KEY (base64) and builds http://localhost links without APP_URL', async () => {
    const app = await createApp({
      adapter: 'express',
      imports: [
        MyanmarPaymentsModule.forRoot({
          env: {
            APP_KEY: `base64:${randomBytes(32).toString('base64')}`,
            MYANMAR_PAYMENTS_FORM_TTL_MINUTES: '30',
          },
        }),
      ],
    });
    try {
      const url = app.get(MyanmarPaymentsService).autoSubmitUrl(form);
      expect(url).toMatch(/^http:\/\/localhost\/myanmar-payments\/form\?payload=/);
      expect(
        (await request(app.getHttpServer()).get(url.slice('http://localhost'.length))).status,
      ).toBe(200);
    } finally {
      await app.close();
    }
  });

  it('needs a secret', async () => {
    const app = await createApp({
      adapter: 'express',
      imports: [
        MyanmarPaymentsModule.forRoot({ env: { MYANMAR_PAYMENTS_FORM_TTL_MINUTES: '30' } }),
      ],
    });
    try {
      const payments = app.get(MyanmarPaymentsService);
      expect(() => payments.autoSubmitUrl(form)).toThrow(ConfigurationError);
      expect(payments.resolveFormPayment('anything')).toBeUndefined();
      const response = await request(app.getHttpServer()).get(
        `/${DEFAULT_FORM_PATH}?payload=anything`,
      );
      expect(response.status).toBe(410);
    } finally {
      await app.close();
    }
  });

  it.each<[string, Record<string, string>, Record<string, unknown>]>([
    ['formLink.secret', {}, { secret: 'x'.repeat(31) }],
    ['formLink.secret', {}, { secret: new Uint8Array(31) }],
    ['MYANMAR_PAYMENTS_FORM_KEY', { MYANMAR_PAYMENTS_FORM_KEY: 'short' }, {}],
    ['MYANMAR_PAYMENTS_FORM_KEY', { MYANMAR_PAYMENTS_FORM_KEY: `base64:${'A'.repeat(40)}` }, {}],
    ['APP_KEY', { APP_KEY: 'base64:c2hvcnQ=' }, {}],
  ])('rejects a %s shorter than 32 bytes', async (key, env, formLink) => {
    const app = await createApp({
      adapter: 'express',
      imports: [
        MyanmarPaymentsModule.forRoot({
          env: { MYANMAR_PAYMENTS_FORM_TTL_MINUTES: '30', ...env },
          formLink,
        }),
      ],
    });
    try {
      const payments = app.get(MyanmarPaymentsService);
      const message = `The myanmar_payments configuration [${key}] must be at least 32 bytes, e.g. base64: followed by 32 random bytes in base64.`;
      expect(() => payments.autoSubmitUrl(form)).toThrow(message);
      expect(() => payments.resolveFormPayment('anything')).toThrow(ConfigurationError);
    } finally {
      await app.close();
    }
  });

  it('accepts a secret of exactly 32 bytes', () => {
    expect(new FormLinkCipher('x'.repeat(32), 'APP_KEY')).toBeInstanceOf(FormLinkCipher);
    expect(() => new FormLinkCipher('x'.repeat(31))).toThrow(
      new ConfigurationError(
        'myanmar_payments',
        'formLink.secret',
        true,
        'at least 32 bytes, e.g. base64: followed by 32 random bytes in base64',
      ),
    );
  });

  it.each(ADAPTERS)('adds the nonce of formRoute.nonce on %s', async (adapter) => {
    const seen: unknown[] = [];
    const app = await createApp({
      adapter,
      imports: [
        MyanmarPaymentsModule.forRoot({
          env: ENV,
          formRoute: {
            nonce: (req, res) => {
              seen.push(req, res);
              return 'n"1';
            },
          },
        }),
      ],
    });
    try {
      const url = app.get(MyanmarPaymentsService).autoSubmitUrl(form);
      const response = await request(app.getHttpServer()).get(url.replace('https://shop.test', ''));
      expect(response.text).toBe(form.toHtml().replace('<script>', '<script nonce="n&#34;1">'));
      expect(seen).toHaveLength(2);
      expect(seen.every((value) => typeof value === 'object' && value !== null)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("reads helmet's nonce by default", () => {
    expect(defaultNonce({}, { locals: { cspNonce: 'express' } })).toBe('express');
    expect(defaultNonce({}, { cspNonce: { script: 'fastify', style: 's' } })).toBe('fastify');
    for (const response of [null, undefined, {}, { locals: {} }, { locals: { cspNonce: 1 } }]) {
      expect(defaultNonce({}, response)).toBeUndefined();
    }
  });

  it("serves helmet's res.locals.cspNonce by default on express", async () => {
    @Module({})
    class NonceModule implements NestModule {
      configure(consumer: MiddlewareConsumer): void {
        consumer
          .apply((_req: unknown, res: { locals: Record<string, unknown> }, next: () => void) => {
            res.locals.cspNonce = 'helmet-nonce';
            next();
          })
          .forRoutes('*');
      }
    }
    const app = await createApp({
      adapter: 'express',
      imports: [NonceModule, MyanmarPaymentsModule.forRoot({ env: ENV })],
    });
    try {
      const url = app.get(MyanmarPaymentsService).autoSubmitUrl(form);
      const response = await request(app.getHttpServer()).get(url.replace('https://shop.test', ''));
      expect(response.text).toContain('<script nonce="helmet-nonce">');
    } finally {
      await app.close();
    }
  });

  it.each([0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 'five', '0', '1.5'])(
    'rejects a ttlMinutes of %s',
    async (ttlMinutes) => {
      const app = await createApp({
        adapter: 'express',
        imports: [MyanmarPaymentsModule.forRoot({ env: ENV, formLink: { ttlMinutes } })],
      });
      try {
        expect(() => app.get(MyanmarPaymentsService).autoSubmitUrl(form)).toThrow(
          new ConfigurationError('form_route', 'ttl_minutes', true),
        );
        expect(() => app.get(MyanmarPaymentsService).autoSubmitUrl(form)).toThrow(
          'The form_route configuration [ttl_minutes] must be a whole number greater than 0.',
        );
      } finally {
        await app.close();
      }
    },
  );

  it.each([undefined, '', '  '])('needs a ttlMinutes, not %j', async (ttl) => {
    const env: Record<string, string> = { ...ENV };
    delete env.MYANMAR_PAYMENTS_FORM_TTL_MINUTES;
    if (ttl !== undefined) {
      env.MYANMAR_PAYMENTS_FORM_TTL_MINUTES = ttl;
    }
    const app = await createApp({
      adapter: 'express',
      imports: [MyanmarPaymentsModule.forRoot({ env })],
    });
    try {
      expect(() => app.get(MyanmarPaymentsService).autoSubmitUrl(form)).toThrow(
        'The form_route configuration is missing [ttl_minutes].',
      );
    } finally {
      await app.close();
    }
  });

  it('reads the lifetime as text from the environment', async () => {
    const app = await createApp({
      adapter: 'express',
      imports: [
        MyanmarPaymentsModule.forRoot({
          env: { ...ENV, MYANMAR_PAYMENTS_FORM_TTL_MINUTES: ' 2 ' },
        }),
      ],
    });
    try {
      const payments = app.get(MyanmarPaymentsService);
      const start = Date.now();
      const payload = payloadOf(payments.autoSubmitUrl(form));
      vi.spyOn(Date, 'now').mockReturnValue(start + 61_000);
      expect(payments.resolveFormPayment(payload)).toEqual(form);
      vi.spyOn(Date, 'now').mockReturnValue(start + 125_000);
      expect(payments.resolveFormPayment(payload)).toBeUndefined();
    } finally {
      await app.close();
    }
  });

  it('can be disabled', async () => {
    const app = await createApp({
      adapter: 'express',
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV, formRoute: { enabled: false } })],
    });
    try {
      expect(() => app.get(MyanmarPaymentsService).autoSubmitUrl(form)).toThrow(
        'The form route is disabled (formRoute.enabled is false).',
      );
      expect((await request(app.getHttpServer()).get(`/${DEFAULT_FORM_PATH}`)).status).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('round-trips a real CyberSource form', async () => {
    const app = await createApp({
      adapter: 'fastify',
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV })],
    });
    try {
      const payments = app.get(MyanmarPaymentsService);
      const payment = payments.cyberSource().hostedCheckout({
        orderId: 'ORD-2',
        amount: Amount.parse('10.50'),
        callbackUrl: 'https://shop.test/payments/callback/cyber-source',
        currency: 'MMK',
        transactionType: 'sale',
        locale: 'en-us',
      });
      const url = payments.autoSubmitUrl(payment);
      const response = await request(app.getHttpServer()).get(url.replace('https://shop.test', ''));
      expect(response.text).toBe(payment.toHtml());
    } finally {
      await app.close();
    }
  });
});

describe('FormLinkCipher', () => {
  const secret = 's'.repeat(32);
  const cipher = new FormLinkCipher(secret);
  const now = 1_000_000;

  it('opens what it sealed until it expires', () => {
    const token = cipher.seal(form, now + 10);
    expect(cipher.open(token, now)).toEqual(form);
    expect(cipher.open(token, now + 10)).toEqual(form);
    expect(cipher.open(token, now + 11)).toBeUndefined();
  });

  it('rejects tokens sealed with another secret', () => {
    expect(
      new FormLinkCipher('o'.repeat(32)).open(cipher.seal(form, now + 10), now),
    ).toBeUndefined();
  });

  /** Encrypts arbitrary JSON the way the cipher does, to test what it accepts. */
  function sealRaw(value: unknown): string {
    const key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret),
        Buffer.alloc(0),
        'laranex/nestjs-myanmar-payments form link v1',
        32,
      ),
    );
    const iv = randomBytes(12);
    const aes = createCipheriv('aes-256-gcm', key, iv);
    const data = Buffer.concat([aes.update(JSON.stringify(value), 'utf8'), aes.final()]);
    return Buffer.concat([iv, data, aes.getAuthTag()]).toString('base64url');
  }

  it.each([
    null,
    'text',
    { o: 'ORD', a: 'https://x', e: 'e', x: now + 10, f: 'fields' },
    { o: 'ORD', a: 'https://x', e: 'e', x: now + 10, f: [['only-name']] },
    { o: 'ORD', a: 'https://x', e: 'e', x: now + 10, f: [[1, 'value']] },
    { o: 'ORD', a: 'https://x', e: 'e', x: now + 10, f: [['name', 2]] },
    { o: 'ORD', a: 'https://x', e: 'e', x: 'later', f: [] },
    { o: 1, a: 'https://x', e: 'e', x: now + 10, f: [] },
  ])('rejects the decrypted payload %j', (value) => {
    expect(cipher.open(sealRaw(value), now)).toBeUndefined();
  });

  it('accepts a well-formed payload', () => {
    const value = { o: 'ORD', a: 'https://x', e: 'multipart/form-data', x: now + 10, f: [] };
    expect(cipher.open(sealRaw(value), now)).toMatchObject({
      orderId: 'ORD',
      action: 'https://x',
      enctype: 'multipart/form-data',
    });
  });
});
