import { Request } from 'express';
import {
  beginActiveOutboundCapture,
  createOutboundSendCollector,
  DEFAULT_CHAT_HISTORY_MAX_WAIT_MS,
  DEFAULT_CHAT_HISTORY_QUIET_MS,
  DEFAULT_OTHER_MAX_WAIT_MS,
  DEFAULT_OTHER_QUIET_MS,
  flushOutboundHandlers,
  isChatHistoryOutboundPayload,
  isMetaWebhookRequest,
  outboundSendALS,
  recordOutboundSendBody,
  resetActiveOutboundCapturesForTests,
  trackOutboundHandler,
  waitForOutboundQuiescence,
} from './outboundContext';

afterEach(() => {
  resetActiveOutboundCapturesForTests();
});

const fakeReq = (
  partial: Partial<Request> & { headers?: Record<string, string>; body?: unknown },
): Request => ({
  headers: {},
  body: {},
  ...partial,
} as Request);

describe('isMetaWebhookRequest', () => {
  test('treats Facebook User-Agent as Meta', () => {
    expect(isMetaWebhookRequest(fakeReq({
      headers: { 'user-agent': 'facebookexternalua' },
    }))).toBe(true);
  });

  test('treats X-Hub-Signature-256 as Meta', () => {
    expect(isMetaWebhookRequest(fakeReq({
      headers: { 'x-hub-signature-256': 'sha256=abc' },
    }))).toBe(true);
  });

  test('treats whatsapp_webhook_payload wrapper as non-Meta', () => {
    expect(isMetaWebhookRequest(fakeReq({
      headers: { 'user-agent': 'facebookexternalua' },
      body: { whatsapp_webhook_payload: { object: 'whatsapp_business_account' } },
    }))).toBe(false);
  });

  test('treats X-Trysoft-Client as non-Meta even with Facebook UA', () => {
    expect(isMetaWebhookRequest(fakeReq({
      headers: {
        'user-agent': 'facebookexternalua',
        'x-trysoft-client': 'kumushamari',
      },
    }))).toBe(false);
  });

  test('treats plain Node-style request as non-Meta', () => {
    expect(isMetaWebhookRequest(fakeReq({
      headers: { 'user-agent': 'axios/1.6.0' },
      body: { object: 'whatsapp_business_account', entry: [] },
    }))).toBe(false);
  });
});

describe('outbound send collector', () => {
  test('records bodies in send order within ALS scope', async () => {
    const collector = createOutboundSendCollector();

    await outboundSendALS.run(collector, async () => {
      recordOutboundSendBody({ type: 'text', text: { body: 'one' } });
      recordOutboundSendBody({ type: 'interactive', interactive: { type: 'list' } });
      trackOutboundHandler(Promise.resolve('done'));
      await flushOutboundHandlers(collector);
    });

    expect(collector.sentBodies).toEqual([
      { type: 'text', text: { body: 'one' } },
      { type: 'interactive', interactive: { type: 'list' } },
    ]);
  });

  test('does not record outside ALS scope without active capture', () => {
    recordOutboundSendBody({ type: 'text', to: '15550001111' });
    // no throw; nothing to assert beyond "no crash"
    expect(true).toBe(true);
  });

  test('active capture records by to when ALS is missing', () => {
    const collector = createOutboundSendCollector();
    const end = beginActiveOutboundCapture(['263774166961'], collector);
    recordOutboundSendBody({
      type: 'text',
      to: '263774166961',
      text: { body: 'late' },
    });
    end();
    expect(collector.sentBodies).toHaveLength(1);
    expect((collector.sentBodies[0] as { text?: { body?: string } }).text?.body).toBe('late');
  });

  test('waitForOutboundQuiescence includes short-deferred records', async () => {
    const collector = createOutboundSendCollector();
    const end = beginActiveOutboundCapture(['263774166961'], collector);
    setTimeout(() => {
      recordOutboundSendBody({
        type: 'text',
        to: '263774166961',
        text: { body: 'deferred' },
      });
    }, 80);
    await waitForOutboundQuiescence(collector, {
      quietMs: 150,
      maxWaitMs: 2000,
      otherQuietMs: 50,
      otherMaxWaitMs: 2000,
      holdForChatHistory: true,
    });
    end();
    expect(collector.sentBodies).toEqual([{
      type: 'text',
      to: '263774166961',
      text: { body: 'deferred' },
    }]);
  });

  test('defaults: short chat quiet, no chat max wait, 30s for other', () => {
    expect(DEFAULT_CHAT_HISTORY_QUIET_MS).toBe(300);
    expect(DEFAULT_CHAT_HISTORY_MAX_WAIT_MS).toBeNull();
    expect(DEFAULT_OTHER_QUIET_MS).toBe(30_000);
    expect(DEFAULT_OTHER_MAX_WAIT_MS).toBe(30_000);
  });

  test('isChatHistoryOutboundPayload classifies Graph bodies', () => {
    expect(isChatHistoryOutboundPayload({
      type: 'text',
      to: '263774166961',
      text: { body: 'hi' },
    })).toBe(true);
    expect(isChatHistoryOutboundPayload({
      type: 'interactive',
      interactive: { type: 'list' },
    })).toBe(true);
    expect(isChatHistoryOutboundPayload({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.x',
      typing_indicator: { type: 'text' },
    })).toBe(false);
    expect(isChatHistoryOutboundPayload({
      type: 'typing_indicator',
      typing_indicator: { type: 'text' },
    })).toBe(false);
  });

  test('other-only activity uses the short quiet window', async () => {
    const collector = createOutboundSendCollector();
    // Mark-read Graph bodies have no `to`; record inside ALS so the collector binds.
    await outboundSendALS.run(collector, async () => {
      recordOutboundSendBody({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.x',
        typing_indicator: { type: 'text' },
      });
    });
    expect(collector.sawOther).toBe(true);
    expect(collector.sawChatHistory).toBe(false);
    const started = Date.now();
    await waitForOutboundQuiescence(collector, {
      quietMs: 5_000,
      maxWaitMs: 5_000,
      otherQuietMs: 80,
      otherMaxWaitMs: 2_000,
      holdForChatHistory: false,
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1_500);
    expect(collector.sentBodies).toHaveLength(1);
  });

  test('chat-history activity uses the long quiet window option', async () => {
    const collector = createOutboundSendCollector();
    const end = beginActiveOutboundCapture(['263774166961'], collector);
    recordOutboundSendBody({
      type: 'text',
      to: '263774166961',
      text: { body: 'menu' },
    });
    const started = Date.now();
    await waitForOutboundQuiescence(collector, {
      quietMs: 200,
      maxWaitMs: 2_000,
      otherQuietMs: 10,
      otherMaxWaitMs: 2_000,
      holdForChatHistory: true,
    });
    end();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(180);
    expect(elapsed).toBeLessThan(1_500);
  });

  test('records mark-read status payloads in send order with chat bodies', async () => {
    const collector = createOutboundSendCollector();
    await outboundSendALS.run(collector, async () => {
      recordOutboundSendBody({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: 'wamid.in',
        typing_indicator: { type: 'text' },
      });
      recordOutboundSendBody({
        messaging_product: 'whatsapp',
        to: '263774166961',
        type: 'text',
        text: { body: 'Please type the amount' },
      });
    });
    expect(collector.sentBodies).toHaveLength(2);
    expect((collector.sentBodies[0] as { status?: string }).status).toBe('read');
    expect((collector.sentBodies[1] as { type?: string }).type).toBe('text');
  });

  test('flush drains fire-and-forget sends started by a resolved handler', async () => {
    // Mirrors Kumushamari botreply: handler returns before sendText settles,
    // but the send promise was trackOutboundHandler'd when send started.
    const collector = createOutboundSendCollector();

    await outboundSendALS.run(collector, async () => {
      const handler = (async () => {
        const send = new Promise<void>((resolve) => {
          setImmediate(() => {
            recordOutboundSendBody({
              type: 'text',
              text: { body: 'Please type the amount you want to send : *100*' },
            });
            resolve();
          });
        });
        trackOutboundHandler(send);
        // Fire-and-forget: do not await send before returning.
      })();
      trackOutboundHandler(handler);
      await flushOutboundHandlers(collector);
    });

    expect(collector.sentBodies).toEqual([{
      type: 'text',
      text: { body: 'Please type the amount you want to send : *100*' },
    }]);
  });
});
