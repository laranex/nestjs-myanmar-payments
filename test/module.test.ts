import { createHmac } from 'node:crypto';

import {
  Amount,
  AyaPay,
  ConfigurationError,
  CyberSource,
  DEFAULT_TIMEOUT_SECONDS,
  KbzPay,
  KbzPayConfig,
  MemoryTokenCache,
  MiniAppPayment,
  WavePay,
  WavePayMiniApp,
  WavePayMiniAppConfig,
  YomaMmqr,
} from '@laranex/myanmar-payments';
import { Inject, Injectable, Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  GATEWAY_NAMES,
  InjectAyaPay,
  InjectCyberSource,
  InjectKbzPay,
  InjectWavePay,
  InjectWavePayMiniApp,
  InjectYomaMmqr,
  KBZ_PAY,
  WAVE_PAY_MINI_APP,
  MYANMAR_PAYMENTS_OPTIONS,
  MyanmarPaymentsModule,
  MyanmarPaymentsService,
  type GatewayName,
  type MyanmarPaymentsModuleOptions,
  type MyanmarPaymentsOptionsFactory,
} from '../src/index.js';
import { ENV, fakeFetch } from './helpers.js';

const KBZ_URLS = {
  apiUrl: ENV.KBZ_PAY_BASE_URL,
  pwaUrl: ENV.KBZ_PAY_PWA_BASE_REDIRECT_URL,
  timeToLiveMinutes: 30,
};

async function service(
  module: Parameters<typeof Test.createTestingModule>[0]['imports'],
): Promise<MyanmarPaymentsService> {
  const moduleRef = await Test.createTestingModule({ imports: module ?? [] }).compile();
  return moduleRef.get(MyanmarPaymentsService);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('MyanmarPaymentsModule.forRoot', () => {
  it('builds every gateway from the environment record', async () => {
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: ENV })]);

    expect(payments.kbzPay()).toBeInstanceOf(KbzPay);
    expect(payments.wavePay()).toBeInstanceOf(WavePay);
    expect(payments.wavePayMiniApp()).toBeInstanceOf(WavePayMiniApp);
    expect(payments.ayaPay()).toBeInstanceOf(AyaPay);
    expect(payments.yomaMmqr()).toBeInstanceOf(YomaMmqr);
    expect(payments.cyberSource()).toBeInstanceOf(CyberSource);
    expect(payments.kbzPay().config.appId).toBe('kp123');
    expect(payments.kbzPay().config.apiUrl).toBe(KbzPayConfig.PRODUCTION_API_URL);
    expect(payments.kbzPay().config.timeoutSeconds).toBe(30);
    expect(payments.wavePay().config.timeToLiveSeconds).toBe(300);
    expect(payments.yomaMmqr().config.apiVersion).toBe('v1rc');
    expect(payments.wavePayMiniApp().config).toMatchObject({
      clientId: 'mini-client',
      clientSecret: 'mini-secret',
      miniAppId: 'MINI456',
      secretKey: 'mini-hash-secret',
      baseUrl: 'https://wave-mini.test',
      timeoutSeconds: 30,
    });
  });

  it('reuses each gateway', async () => {
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: ENV })]);
    expect(payments.kbzPay()).toBe(payments.kbzPay());
    expect(payments.yomaMmqr()).toBe(payments.yomaMmqr());
    expect(payments.wavePayMiniApp()).toBe(payments.wavePayMiniApp());
  });

  it('reads process.env by default', async () => {
    vi.stubEnv('KBZ_PAY_APP_ID', 'from-process');
    vi.stubEnv('KBZ_PAY_APP_KEY', 'key');
    vi.stubEnv('KBZ_PAY_MERCHANT_CODE', 'code');
    vi.stubEnv('KBZ_PAY_BASE_URL', ENV.KBZ_PAY_BASE_URL);
    vi.stubEnv('KBZ_PAY_PWA_BASE_REDIRECT_URL', ENV.KBZ_PAY_PWA_BASE_REDIRECT_URL);
    vi.stubEnv('KBZ_PAY_TIME_TO_LIVE_IN_MINUTES', '30');
    vi.stubEnv('MYANMAR_PAYMENTS_HTTP_TIMEOUT', '12');
    const payments = await service([MyanmarPaymentsModule.forRoot()]);
    expect(payments.kbzPay().config.appId).toBe('from-process');
    expect(payments.kbzPay().config.timeoutSeconds).toBe(12);
  });

  it('prefers explicit gateway options over the environment', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRoot({
        env: ENV,
        kbzPay: {
          ...KBZ_URLS,
          appId: 'explicit',
          appKey: 'key',
          merchantCode: 'code',
          timeoutSeconds: 10,
        },
        wavePay: undefined,
      }),
    ]);
    expect(payments.kbzPay().config.appId).toBe('explicit');
    expect(payments.kbzPay().config.timeoutSeconds).toBe(10);
    expect(payments.wavePay().config.merchantId).toBe('testmerchantID');
  });

  it('merges gateway options with the environment per setting', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRoot({
        env: { ...ENV, MYANMAR_PAYMENTS_HTTP_TIMEOUT: '12' },
        kbzPay: { appId: 'explicit', appKey: undefined },
        wavePay: { merchantName: 'Option shop' },
        wavePayMiniApp: { miniAppId: 'OPTION_APP', secretKey: undefined },
        cyberSource: { profileId: 'option-profile' },
      }),
    ]);
    expect(payments.kbzPay().config).toMatchObject({
      appId: 'explicit',
      appKey: ENV.KBZ_PAY_APP_KEY,
      merchantCode: ENV.KBZ_PAY_MERCHANT_CODE,
      timeoutSeconds: 12,
    });
    expect(payments.wavePay().config).toMatchObject({
      merchantName: 'Option shop',
      merchantId: ENV.WAVE_PAY_MERCHANT_ID,
      timeoutSeconds: 12,
    });
    expect(payments.wavePayMiniApp().config).toMatchObject({
      miniAppId: 'OPTION_APP',
      secretKey: ENV.WAVE_PAY_MINI_APP_SECRET_KEY,
      clientId: ENV.WAVE_PAY_MINI_APP_CLIENT_ID,
      timeoutSeconds: 12,
    });
    expect(payments.cyberSource().config).toMatchObject({
      profileId: 'option-profile',
      accessKey: ENV.CYBER_SOURCE_ACCESS_KEY,
    });

    const partial = await service([
      MyanmarPaymentsModule.forRoot({ env: {}, kbzPay: { appId: 'only-id' } }),
    ]);
    expect(() => partial.kbzPay()).toThrow('The kbz_pay configuration is missing [app_key].');
  });

  it('merges gateway options with a ConfigService environment', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRootAsync({
        imports: [ConfigModule.forRoot({ ignoreEnvFile: true, load: [() => ({ ...ENV })] })],
        inject: [ConfigService],
        useFactory: (config: ConfigService) => ({
          env: config,
          yomaMmqr: { merchantId: 'option-merchant' },
        }),
      }),
    ]);
    expect(payments.yomaMmqr().config).toMatchObject({
      merchantId: 'option-merchant',
      clientId: ENV.YOMA_MMQR_CLIENT_ID,
      timeoutSeconds: 30,
    });
  });

  it('accepts SDK config instances', async () => {
    const config = new KbzPayConfig({
      appId: 'instance',
      appKey: 'key',
      merchantCode: 'code',
      timeoutSeconds: 30,
      ...KBZ_URLS,
    });
    const miniApp = new WavePayMiniAppConfig({
      clientId: 'c',
      clientSecret: 's',
      miniAppId: 'APP',
      secretKey: 'k',
      baseUrl: WavePayMiniAppConfig.PRODUCTION_URL,
    });
    const payments = await service([
      MyanmarPaymentsModule.forRoot({ kbzPay: config, wavePayMiniApp: miniApp, env: {} }),
    ]);
    expect(payments.kbzPay().config).toBe(config);
    expect(payments.wavePayMiniApp().config).toBe(miniApp);
  });

  it('boots without credentials and names the missing one on first use', async () => {
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: {} })]);
    for (const name of GATEWAY_NAMES) {
      expect(() => payments.gateway(name)).toThrow(ConfigurationError);
    }
    expect(() => payments.kbzPay()).toThrow('The kbz_pay configuration is missing [app_id].');
    expect(() => payments.wavePayMiniApp()).toThrow(
      'The wave_pay_mini_app configuration is missing [client_id].',
    );
  });

  it('maps gateway names and rejects unknown ones', async () => {
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: ENV })]);
    expect(payments.gateway('kbz-pay')).toBe(payments.kbzPay());
    expect(payments.gateway('wave-pay')).toBe(payments.wavePay());
    expect(payments.gateway('wave-pay-mini-app')).toBe(payments.wavePayMiniApp());
    expect(payments.gateway('aya-pay')).toBe(payments.ayaPay());
    expect(payments.gateway('yoma-mmqr')).toBe(payments.yomaMmqr());
    expect(payments.gateway('cyber-source')).toBe(payments.cyberSource());
    expect(() => payments.gateway('paypal' as GatewayName)).toThrow(
      'Unknown payment gateway [paypal]; use one of kbz-pay, wave-pay, wave-pay-mini-app, aya-pay, yoma-mmqr, cyber-source.',
    );
  });

  it('passes fetch to the gateways', async () => {
    const fetch = fakeFetch({
      '/precreate': {
        Response: { result: 'SUCCESS', code: '0', prepay_id: 'P1', qrCode: 'kbzpay://qr' },
      },
    });
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: ENV, fetch })]);
    const qr = await payments.kbzPay().qr({
      orderId: 'ORDER_1',
      amount: Amount.kyat(1000),
      callbackUrl: 'https://shop.test/cb',
    });
    expect(qr.qrString).toBe('kbzpay://qr');
    expect(fetch.calls).toHaveLength(1);
  });

  it('signs a Wave Pay Mini App payment without calling the gateway', async () => {
    const fetch = fakeFetch({});
    const payments = await service([MyanmarPaymentsModule.forRoot({ env: ENV, fetch })]);
    const payment = payments.wavePayMiniApp().payment({
      orderId: 'ORDER_MINI_1',
      callbackUrl: 'https://shop.test/payments/callback/wave-pay-mini-app',
      merchantReferenceId: 'ref-001',
      items: [
        { name: 'Ticket', amount: 3000 },
        { name: 'Snack', amount: Amount.kyat(2000) },
      ],
    });
    expect(payment).toBeInstanceOf(MiniAppPayment);
    expect(payment.flow).toBe('mini_app');
    expect(JSON.parse(JSON.stringify(payment))).toEqual({
      amount: 5000,
      miniAppID: 'MINI456',
      merchantRefID: 'ref-001',
      orderID: 'ORDER_MINI_1',
      callBackUrl: 'https://shop.test/payments/callback/wave-pay-mini-app',
      hashValue: createHmac('sha256', ENV.WAVE_PAY_MINI_APP_SECRET_KEY)
        .update(
          '5000ORDER_MINI_1MINI456ref-001https://shop.test/payments/callback/wave-pay-mini-app',
        )
        .digest('hex'),
      items: [
        { name: 'Ticket', amount: 3000 },
        { name: 'Snack', amount: 2000 },
      ],
    });
    expect(payment.toJsonString()).toBe(JSON.stringify(payment));
    expect(fetch.calls).toHaveLength(0);
  });

  it('defaults the HTTP timeout to 30 seconds when it is unset or blank', async () => {
    const without = (key: keyof typeof ENV): Record<string, string> =>
      Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== key));
    for (const env of [
      without('MYANMAR_PAYMENTS_HTTP_TIMEOUT'),
      { ...ENV, MYANMAR_PAYMENTS_HTTP_TIMEOUT: '   ' },
    ]) {
      const payments = await service([MyanmarPaymentsModule.forRoot({ env })]);
      for (const config of [
        payments.kbzPay().config,
        payments.wavePay().config,
        payments.wavePayMiniApp().config,
        payments.ayaPay().config,
        payments.yomaMmqr().config,
      ]) {
        expect(config.timeoutSeconds).toBe(DEFAULT_TIMEOUT_SECONDS);
      }
      expect(payments.cyberSource()).toBeInstanceOf(CyberSource);
    }
    const explicit = await service([
      MyanmarPaymentsModule.forRoot({
        env: {},
        kbzPay: { ...KBZ_URLS, appId: 'id', appKey: 'key', merchantCode: 'code' },
      }),
    ]);
    expect(explicit.kbzPay().config.timeoutSeconds).toBe(30);
  });

  it('names every missing or invalid required setting', async () => {
    const without = (key: keyof typeof ENV): Record<string, string> =>
      Object.fromEntries(Object.entries(ENV).filter(([name]) => name !== key));

    const ttl = await service([
      MyanmarPaymentsModule.forRoot({ env: without('WAVE_PAY_TIME_TO_LIVE_IN_SECONDS') }),
    ]);
    expect(() => ttl.wavePay()).toThrow(
      'The wave_pay configuration is missing [time_to_live_in_seconds].',
    );
    const redirect = await service([
      MyanmarPaymentsModule.forRoot({ env: without('WAVE_PAY_BASE_REDIRECT_URL') }),
    ]);
    expect(() => redirect.wavePay()).toThrow(
      'The wave_pay configuration is missing [base_redirect_url].',
    );
    const secret = await service([
      MyanmarPaymentsModule.forRoot({ env: without('YOMA_MMQR_WEBHOOK_SECRET') }),
    ]);
    expect(() => secret.yomaMmqr()).toThrow(
      'The yoma_mmqr configuration is missing [webhook_secret].',
    );
    const version = await service([
      MyanmarPaymentsModule.forRoot({ env: without('YOMA_MMQR_API_VERSION') }),
    ]);
    expect(() => version.yomaMmqr()).toThrow(
      'The yoma_mmqr configuration is missing [api_version].',
    );
    const name = await service([
      MyanmarPaymentsModule.forRoot({
        env: { ...without('WAVE_PAY_MERCHANT_NAME'), APP_NAME: 'Shop' },
      }),
    ]);
    expect(() => name.wavePay()).toThrow('The wave_pay configuration is missing [merchant_name].');
    const invalid = await service([
      MyanmarPaymentsModule.forRoot({ env: { ...ENV, MYANMAR_PAYMENTS_HTTP_TIMEOUT: 'soon' } }),
    ]);
    expect(() => invalid.kbzPay()).toThrow(
      'The kbz_pay configuration [timeout_in_seconds] must be a whole number greater than 0.',
    );
  });

  it.each([
    [{}, { MYANMAR_PAYMENTS_HTTP_TIMEOUT: '7' }, 7000],
    [{}, { MYANMAR_PAYMENTS_HTTP_TIMEOUT: '' }, 30000],
    [
      {
        kbzPay: {
          appId: 'id',
          appKey: 'key',
          merchantCode: 'code',
          timeoutSeconds: 2,
          timeToLiveMinutes: 30,
          apiUrl: ENV.KBZ_PAY_BASE_URL,
          pwaUrl: ENV.KBZ_PAY_PWA_BASE_REDIRECT_URL,
        },
      },
      {},
      2000,
    ],
  ])('sets the timeout from %j and %j', async (options, env, expected) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = fakeFetch({ '/precreate': { Response: { result: 'SUCCESS', code: '0' } } });
    const payments = await service([
      MyanmarPaymentsModule.forRoot({ ...options, env: { ...ENV, ...env }, fetch }),
    ]);
    await payments
      .kbzPay()
      .qr({ orderId: 'ORDER_1', amount: 1000, callbackUrl: 'https://shop.test/cb' })
      .catch(() => undefined);
    expect(timeout).toHaveBeenCalledWith(expected);
  });

  it('exposes the options under MYANMAR_PAYMENTS_OPTIONS', async () => {
    const options: MyanmarPaymentsModuleOptions = { env: ENV };
    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRoot(options)],
    }).compile();
    expect(moduleRef.get(MYANMAR_PAYMENTS_OPTIONS)).toEqual(options);
  });

  it('treats undefined extras as their defaults', async () => {
    const module = MyanmarPaymentsModule.forRoot({
      env: ENV,
      isGlobal: undefined,
      formRoute: undefined,
    });
    expect(module.global).toBe(false);
    expect(module.controllers).toHaveLength(1);
  });

  it('is visible everywhere with isGlobal', async () => {
    @Injectable()
    class Checkout {
      constructor(@Inject(MyanmarPaymentsService) readonly payments: MyanmarPaymentsService) {}
    }
    @Module({ providers: [Checkout] })
    class ShopModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV, isGlobal: true }), ShopModule],
    }).compile();
    expect(moduleRef.get(Checkout).payments.kbzPay()).toBeInstanceOf(KbzPay);
  });
});

describe('MyanmarPaymentsModule.forRootAsync', () => {
  it('reads the environment through ConfigService', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRootAsync({
        imports: [ConfigModule.forRoot({ ignoreEnvFile: true, load: [() => ({ ...ENV })] })],
        inject: [ConfigService],
        useFactory: (config: ConfigService) => ({ env: config }),
      }),
    ]);
    expect(payments.kbzPay().config.appId).toBe('kp123');
    expect(payments.yomaMmqr().config.merchantId).toBe('M001');
  });

  it('turns non-string ConfigService values into strings', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRootAsync({
        imports: [
          ConfigModule.forRoot({
            ignoreEnvFile: true,
            load: [
              () => ({
                ...ENV,
                MYANMAR_PAYMENTS_HTTP_TIMEOUT: 5,
                KBZ_PAY_BASE_URL: { nested: true },
              }),
            ],
          }),
        ],
        inject: [ConfigService],
        useFactory: (config: ConfigService) => ({ env: config }),
      }),
    ]);
    expect(payments.yomaMmqr().config.timeoutSeconds).toBe(5);
    expect(() => payments.kbzPay()).toThrow('The kbz_pay configuration is missing [api_url].');
  });

  it('lets tests override the options', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRootAsync({ useFactory: () => ({ env: {} }) })],
    })
      .overrideProvider(MYANMAR_PAYMENTS_OPTIONS)
      .useValue({ env: ENV })
      .compile();
    expect(moduleRef.get(MyanmarPaymentsService).kbzPay().config.appId).toBe('kp123');
  });

  it('builds the options with an async factory', async () => {
    const payments = await service([
      MyanmarPaymentsModule.forRootAsync({
        useFactory: async () => {
          await Promise.resolve();
          return {
            env: {},
            ayaPay: {
              appKey: 'async-key',
              appSecret: 'secret',
              timeoutSeconds: 30,
              baseUrl: ENV.AYA_PAY_BASE_URL,
            },
          };
        },
      }),
    ]);
    expect(payments.ayaPay().config.appKey).toBe('async-key');
  });

  it('builds the options with an options factory class', async () => {
    @Injectable()
    class PaymentsConfig implements MyanmarPaymentsOptionsFactory {
      createMyanmarPaymentsOptions(): MyanmarPaymentsModuleOptions {
        return {
          env: ENV,
          cyberSource: {
            profileId: 'p',
            accessKey: 'a',
            secretKey: 's',
            baseUrl: ENV.CYBER_SOURCE_BASE_URL,
          },
        };
      }
    }
    const payments = await service([
      MyanmarPaymentsModule.forRootAsync({ useClass: PaymentsConfig }),
    ]);
    expect(payments.cyberSource().config.profileId).toBe('p');
  });
});

describe('gateway injection', () => {
  @Injectable()
  class Gateways {
    constructor(
      @InjectKbzPay() readonly kbzPay: KbzPay,
      @InjectWavePay() readonly wavePay: WavePay,
      @InjectWavePayMiniApp() readonly wavePayMiniApp: WavePayMiniApp,
      @InjectAyaPay() readonly ayaPay: AyaPay,
      @InjectYomaMmqr() readonly yomaMmqr: YomaMmqr,
      @InjectCyberSource() readonly cyberSource: CyberSource,
    ) {}
  }

  async function gateways(options: MyanmarPaymentsModuleOptions): Promise<Gateways> {
    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRoot(options)],
      providers: [Gateways],
    }).compile();
    await moduleRef.init();
    return moduleRef.get(Gateways);
  }

  it('injects the SDK gateways', async () => {
    const injected = await gateways({ env: ENV });
    expect(injected.kbzPay).toBeInstanceOf(KbzPay);
    expect(injected.wavePay).toBeInstanceOf(WavePay);
    expect(injected.wavePayMiniApp).toBeInstanceOf(WavePayMiniApp);
    expect(injected.ayaPay).toBeInstanceOf(AyaPay);
    expect(injected.yomaMmqr).toBeInstanceOf(YomaMmqr);
    expect(injected.cyberSource).toBeInstanceOf(CyberSource);
    expect(injected.kbzPay.constructor).toBe(KbzPay);
    expect(injected.kbzPay.config.appId).toBe('kp123');
    expect(injected.wavePay.config.merchantId).toBe('testmerchantID');
    expect(injected.ayaPay.config.appKey).toBe('aya-key');
    expect(injected.yomaMmqr.config.merchantId).toBe('M001');
    expect(injected.cyberSource.config.profileId).toBe('profile');
    expect(injected.wavePayMiniApp.config.miniAppId).toBe('MINI456');
  });

  it('injects the Wave Pay Mini App gateway the service builds', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV })],
    }).compile();
    const miniApp = moduleRef.get<WavePayMiniApp>(WAVE_PAY_MINI_APP);
    const service = moduleRef.get(MyanmarPaymentsService);
    expect(miniApp.config).toBe(service.wavePayMiniApp().config);
    expect(miniApp.signer).toBe(service.wavePayMiniApp().signer);
  });

  it('forwards methods and fields to the gateway the service builds', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [MyanmarPaymentsModule.forRoot({ env: ENV })],
    }).compile();
    const kbz = moduleRef.get<KbzPay>(KBZ_PAY);
    const service = moduleRef.get(MyanmarPaymentsService);

    expect(kbz.config).toBe(service.kbzPay().config);
    expect(kbz.signer).toBe(service.kbzPay().signer);
    expect(kbz.handleCallback).toBe(kbz.handleCallback);
    const payment = kbz.app.bind(kbz);
    expect(typeof payment).toBe('function');
    const form = (
      moduleRef.get(MyanmarPaymentsService).cyberSource() as CyberSource
    ).hostedCheckout({
      orderId: 'ORD-1',
      amount: Amount.parse('10.50'),
      callbackUrl: 'https://shop.test/cb',
      currency: 'MMK',
      transactionType: 'sale',
      locale: 'en-us',
    });
    expect(form.fields.length).toBeGreaterThan(0);
  });

  it('builds the gateway on first use, so unconfigured gateways do not fail at startup', async () => {
    const injected = await gateways({ env: {} });
    expect(injected.kbzPay).toBeInstanceOf(KbzPay);
    expect((injected.kbzPay as unknown as { then?: unknown }).then).toBeUndefined();
    expect(() => injected.kbzPay.handleCallback(undefined as never)).toThrow(ConfigurationError);
    expect(() => injected.kbzPay.config).toThrow(ConfigurationError);
  });

  it('reads other properties once the gateway is built', async () => {
    const injected = await gateways({ env: ENV });
    expect((injected.yomaMmqr as unknown as { cache?: unknown }).cache).toBeUndefined();
    injected.yomaMmqr.handleCallback.bind(injected.yomaMmqr);
    await injected.yomaMmqr.forgetToken();
    expect((injected.yomaMmqr as unknown as { cache?: unknown }).cache).toBeInstanceOf(
      MemoryTokenCache,
    );
  });
});
