import express from 'express';
import request from 'supertest';
import { createBot } from './createBot';
import { recordOutboundSendBody, trackOutboundHandler } from './outboundContext';

const webhookPath = '/webhook/whatsapp';
const phoneNumberId = 'test-phone-id-123';

const inboundTextPayload = {
  object: 'whatsapp_business_account',
  entry: [{
    changes: [{
      value: {
        messages: [{
          from: '15551234567',
          id: 'wamid.test',
          timestamp: '1640995200',
          type: 'text',
          text: { body: 'Hello' },
        }],
        contacts: [{ profile: { name: 'Test' } }],
        metadata: {
          phone_number_id: phoneNumberId,
          display_phone_number: '15557654321',
        },
      },
    }],
  }],
};

const inboundHiPayload = {
  object: 'whatsapp_business_account',
  entry: [{
    changes: [{
      value: {
        messages: [{
          from: '263774166961',
          id: 'wamid.hi-repro',
          timestamp: '1640995300',
          type: 'text',
          text: { body: 'hi' },
        }],
        contacts: [{ profile: { name: 'Customer' } }],
        metadata: {
          phone_number_id: phoneNumberId,
          display_phone_number: '27760698492',
        },
      },
    }],
  }],
};

describe('webhook Meta vs client responses', () => {
  const bot = createBot(phoneNumberId, 'test-token', { version: 'v25.0' });
  let app: express.Application;
  const prevEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    // Pass an app so startExpressServer does not bind a real port.
    ({ app } = await bot.startExpressServer({
      app: express(),
      webhookPath,
      webhookVerifyToken: 'test-verify',
    }));
  });

  beforeEach(() => {
    // Keep suite fast: production has no chat max (caller disconnect);
    // tests set short caps so empty holds do not hang.
    [
      'TRYSOFT_OUTBOUND_QUIET_MS',
      'TRYSOFT_OUTBOUND_MAX_WAIT_MS',
      'TRYSOFT_OUTBOUND_OTHER_QUIET_MS',
      'TRYSOFT_OUTBOUND_OTHER_MAX_WAIT_MS',
    ].forEach((key) => {
      prevEnv[key] = process.env[key];
    });
    process.env.TRYSOFT_OUTBOUND_QUIET_MS = '50';
    process.env.TRYSOFT_OUTBOUND_MAX_WAIT_MS = '400';
    process.env.TRYSOFT_OUTBOUND_OTHER_QUIET_MS = '50';
    process.env.TRYSOFT_OUTBOUND_OTHER_MAX_WAIT_MS = '400';
  });

  afterEach(() => {
    Object.keys(prevEnv).forEach((key) => {
      if (prevEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prevEnv[key];
      }
    });
  });

  test('Meta User-Agent gets plain 200 with no sent_messages body', async () => {
    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'facebookexternalua')
      .send(inboundTextPayload)
      .expect(200);

    // express sendStatus(200) → text "OK", no JSON sent_messages
    expect(res.text).toBe('OK');
    expect(res.body).toEqual({});
  });

  test('non-Meta client gets JSON with ordered sent_messages (empty when no sends)', async () => {
    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'axios/1.6.0')
      .send(inboundTextPayload)
      .expect(200);

    expect(res.body).toEqual({
      success: true,
      sent_messages: [],
    });
  });

  test('X-Trysoft-Client forces client response even with Facebook UA', async () => {
    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'facebookexternalua')
      .set('X-Trysoft-Client', 'node-app')
      .send(inboundTextPayload)
      .expect(200);

    expect(res.body).toEqual({
      success: true,
      sent_messages: [],
    });
  });

  test('whatsapp_webhook_payload wrapper returns client JSON', async () => {
    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'facebookexternalua')
      .send({ whatsapp_webhook_payload: inboundTextPayload })
      .expect(200);

    expect(res.body).toEqual({
      success: true,
      sent_messages: [],
    });
  });

  test('captures main-menu style send when async handler awaits (PubSub must be sync)', async () => {
    // Mirrors Kumushamari: bot.on('message') → await getCheckUser → await sendList.
    // Root cause of empty sent_messages: PubSub.publish() deferred subscribers to
    // setImmediate, so the webhook responded before the handler ran / recorded.
    // This test records via the same ALS helper sendRequestHelper uses, after an
    // await, without calling Graph (createBot.test already covers live sends).
    bot.on('message', async (msg) => {
      if (!('from' in msg) || msg.data?.text !== 'hi') {
        return;
      }
      await Promise.resolve();
      recordOutboundSendBody({
        messaging_product: 'whatsapp',
        to: msg.from,
        type: 'interactive',
        interactive: {
          type: 'list',
          body: { text: 'Good afternoon Customer 👋\n\nPlease choose an option' },
          action: {
            button: 'Menu',
            sections: [{
              title: 'Main',
              rows: [
                { id: 'menu_cr', title: 'Check Rate', description: 'Rates' },
                { id: 'menu_co', title: 'Send Money', description: 'Transfer' },
              ],
            }],
          },
        },
      });
    });

    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'Go-http-client/1.1')
      .set('X-Trysoft-Client', 'whatomate')
      .send(inboundHiPayload)
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.sent_messages)).toBe(true);
    expect(res.body.sent_messages.length).toBeGreaterThanOrEqual(1);

    const listPayload = res.body.sent_messages.find(
      (body: { type?: string; interactive?: { type?: string } }) => (
        body?.type === 'interactive' && body?.interactive?.type === 'list'
      ),
    );
    expect(listPayload).toBeDefined();
    expect(listPayload.to).toBe('263774166961');
    expect(listPayload.interactive.action.button).toBe('Menu');
  });

  test('captures fire-and-forget botreply-style send without awaiting in handler', async () => {
    // Mirrors Kumushamari Calculate (`cl`): botreply → sendText().then(r => r)
    // with no await. sendRequestHelper must track the in-flight promise so
    // flushOutboundHandlers waits before returning sent_messages.
    bot.on('message', async (msg) => {
      if (!('from' in msg) || msg.data?.id !== 'cl') {
        return;
      }
      // Fire-and-forget like messaging.js botreply — schedule record after
      // the handler returns, and track the promise so flush drains it
      // (same registration sendRequestHelper now does on every Graph send).
      const send = new Promise<void>((resolve) => {
        setImmediate(() => {
          recordOutboundSendBody({
            messaging_product: 'whatsapp',
            to: msg.from,
            type: 'text',
            text: {
              body: 'Please type the amount you want to send : *100*',
              preview_url: false,
            },
          });
          resolve();
        });
      });
      trackOutboundHandler(send);
      // Return without awaiting send (botreply behavior).
    });

    const calculatePayload = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            messages: [{
              from: '263774166961',
              id: 'wamid.calculate-repro',
              timestamp: '1640995400',
              type: 'interactive',
              interactive: {
                type: 'button_reply',
                button_reply: { id: 'cl', title: 'Calculate' },
              },
            }],
            contacts: [{ profile: { name: 'Customer' } }],
            metadata: {
              phone_number_id: phoneNumberId,
              display_phone_number: '27760698492',
            },
          },
        }],
      }],
    };

    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'Go-http-client/1.1')
      .set('X-Trysoft-Client', 'whatomate')
      .send(calculatePayload)
      .expect(200);

    expect(res.body.success).toBe(true);
    const textPayload = res.body.sent_messages.find(
      (body: { type?: string; text?: { body?: string } }) => body?.type === 'text',
    );
    expect(textPayload).toBeDefined();
    expect(textPayload.to).toBe('263774166961');
    expect(textPayload.text.body).toMatch(/amount/i);
  });

  test('captures late send after handler returns (POP-style deferred callback)', async () => {
    // Mirrors Kumushamari addPop: handler returns, then ~100ms later a callback
    // fires botreply without having tracked the promise up-front. Quiescence
    // wait + active wa_id capture must still include those bodies.
    process.env.TRYSOFT_OUTBOUND_QUIET_MS = '200';
    process.env.TRYSOFT_OUTBOUND_MAX_WAIT_MS = '2000';

    bot.on('message', async (msg) => {
      if (!('from' in msg) || msg.data?.text !== '12357') {
        return;
      }
      // Intentionally do NOT trackOutboundHandler — simulates request() callback
      // scheduled from within the handler (ALS / active capture still open).
      setTimeout(() => {
        recordOutboundSendBody({
          messaging_product: 'whatsapp',
          to: msg.from,
          type: 'text',
          text: { body: '🚨 Bot alert\npop_upload_failed\n\nphone: 263774166961\norderId: 12357' },
        });
        recordOutboundSendBody({
          messaging_product: 'whatsapp',
          to: msg.from,
          type: 'text',
          text: {
            body: '*Order or Reference 12357 Not Found*\n\nPlease type the correct *Order or Reference Number*',
          },
        });
      }, 100);
    });

    const orderPayload = {
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            messages: [{
              from: '263774166961',
              id: 'wamid.order-12357',
              timestamp: '1640995500',
              type: 'text',
              text: { body: '12357' },
            }],
            contacts: [{ profile: { name: 'Customer' }, wa_id: '263774166961' }],
            metadata: {
              phone_number_id: phoneNumberId,
              display_phone_number: '27760698492',
            },
          },
        }],
      }],
    };

    const res = await request(app)
      .post(webhookPath)
      .set('User-Agent', 'Go-http-client/1.1')
      .set('X-Trysoft-Client', 'whatomate')
      .send(orderPayload)
      .expect(200);

    expect(res.body.success).toBe(true);
    const texts = (res.body.sent_messages as Array<{ type?: string; text?: { body?: string } }>)
      .filter((b) => b?.type === 'text')
      .map((b) => b.text?.body || '');
    expect(texts.some((t) => t.includes('pop_upload_failed'))).toBe(true);
    expect(texts.some((t) => t.includes('12357 Not Found'))).toBe(true);
  });
});
