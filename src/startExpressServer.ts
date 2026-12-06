import express, { Application, Request, Response } from 'express';
import { Server } from 'http';
import PubSub from 'pubsub-js';
import { FreeFormObject } from './utils/misc';
import { PubSubEvent, PubSubEvents } from './utils/pubSub';
import { CallWebhookPayload, GroupWebhookPayload, Message } from './createBot.types';
import {
  beginActiveOutboundCapture,
  createOutboundSendCollector,
  flushOutboundHandlers,
  isMetaWebhookRequest,
  outboundSendALS,
  waitForOutboundQuiescence,
} from './outboundContext';

const GROUP_WEBHOOK_FIELDS = new Set([
  PubSubEvents.group_lifecycle_update,
  PubSubEvents.group_participants_update,
  PubSubEvents.group_settings_update,
  PubSubEvents.group_status_update,
]);

export interface ServerOptions {
  app?: Application;
  useMiddleware?: (app: Application) => void;
  port?: number;
  webhookPath?: string;
  webhookVerifyToken?: string;
}

export interface ExpressServer {
  server?: Server;
  app: Application;
}

export const startExpressServer = (
  options?: ServerOptions,
): Promise<ExpressServer> => new Promise((resolve) => {
  const app = options?.app || express();

  app.use(express.json());

  if (options?.useMiddleware) {
    options.useMiddleware(app);
  }

  const webhookPath = options?.webhookPath || '/webhook/whatsapp';

  function doFieldWebhook(req: any) {
    const change = req.body.entry[0].changes[0];
    const webhookField = change.field as PubSubEvent;
    const value = change.value || {};
    const fromPhoneNumberId = value.metadata?.phone_number_id
      || value.phone_number_id
      || req.body.entry[0].id;
    const fromPhoneNumber = value.metadata?.display_phone_number;

    const payload: GroupWebhookPayload | CallWebhookPayload = {
      wab_pid: fromPhoneNumberId,
      wab_number: fromPhoneNumber,
      field: webhookField,
      data: value,
    };

    [
      `bot-${fromPhoneNumberId}-${webhookField}`,
    ].forEach((e) => PubSub.publishSync(e, payload));
  }

  function doMessage(req: any) {
    const messages = req.body.entry[0].changes[0].value?.messages;
    if (!messages?.[0]) {
      return;
    }

    const {
      from,
      id,
      timestamp,
      type,
      group_id: groupId,
      ...rest
    } = messages[0];
    const fromPhoneNumberId = req.body.entry[0].changes[0].value.metadata.phone_number_id;
    const fromPhoneNumber = req.body.entry[0].changes[0].value.metadata.display_phone_number;

    let event: PubSubEvent | undefined;
    let data: FreeFormObject | undefined;

    switch (type) {
      case 'text':
        event = PubSubEvents.text;
        data = { text: rest.text?.body };
        break;

      case 'image':
      case 'document':
      case 'audio':
      case 'video':
      case 'sticker':
      case 'location':
      case 'order':
      case 'contacts':
      case 'reaction':
        event = PubSubEvents[type as PubSubEvent];
        data = rest[type];
        break;
      case 'interactive':
        event = rest.interactive.type;
        data = {
          ...(rest.interactive.list_reply
            || rest.interactive.button_reply
            || rest.interactive.nfm_reply
            || rest.interactive.call_permission_reply),
        };
        break;

      // Template quick-reply button (type: button) — normalize as button_reply
      case 'button':
        event = PubSubEvents.button_reply;
        data = {
          id: rest.button?.payload,
          title: rest.button?.text,
        };
        break;

      default:
        break;
    }

    if (rest.context) {
      data = {
        ...data,
        context: rest.context,
      };
    }
    const name = req.body.entry[0].changes[0].value.contacts?.[0]?.profile?.name ?? undefined;
    // eslint-disable-next-line
    const wab_pid = fromPhoneNumberId;
    // eslint-disable-next-line
    const wab_number = fromPhoneNumber;

    if (event && data) {
      const payload: Message = {
        wab_pid,
        wab_number,
        from,
        name,
        id,
        timestamp,
        type: event,
        data,
        ...(groupId ? { group_id: groupId } : {}),
      };

      // publishSync: subscribers must run inside the inbound ALS scope so
      // non-Meta clients can await handler promises and collect sent_messages
      // before the HTTP response is written. Async publish() defers to
      // setImmediate and the webhook returns empty sent_messages first.
      [
        `bot-${fromPhoneNumberId}-message`,
        `bot-${fromPhoneNumberId}-${event}`,
      ].forEach((e) => PubSub.publishSync(e, payload));
    }
  }

  if (options?.webhookVerifyToken) {
    app.get(webhookPath, (req, res) => {
      if (!req.query) {
        res.sendStatus(403);
        return;
      }

      const mode = req.query['hub.mode'];
      const verifyToken = req.query['hub.verify_token'];
      const challenge = req.query['hub.challenge'];

      if (!mode || !verifyToken || !challenge) {
        res.sendStatus(403);
        return;
      }

      if (mode === 'subscribe' && verifyToken === options.webhookVerifyToken) {
        // eslint-disable-next-line no-console
        console.log('✔️ Webhook verified');
        res.setHeader('content-type', 'text/plain');
        res.send(challenge);
        return;
      }

      res.sendStatus(403);
    });
  }

  /**
   * Process one inbound webhook body (after optional unwrap). Returns:
   * - 'handled' when messages/fields were dispatched
   * - 'statuses' for delivery receipts
   * - 'empty' when nothing actionable
   * - 'invalid' when the payload is not Meta-shaped
   */
  function processWebhookBody(req: Request): 'handled' | 'statuses' | 'empty' | 'invalid' {
    if (req.body?.entry?.[0]?.changes?.[0]?.value?.messages?.[0]) {
      doMessage(req);
      return 'handled';
    }

    const field = req.body?.entry?.[0]?.changes?.[0]?.field;

    if (field && GROUP_WEBHOOK_FIELDS.has(field)) {
      doFieldWebhook(req);
      return 'handled';
    }

    if (field === PubSubEvents.calls) {
      doFieldWebhook(req);
      return 'handled';
    }

    if (!req.body.object || !req.body.entry?.[0]?.changes?.[0]?.value) {
      return 'invalid';
    }
    if (req.body?.entry?.[0]?.changes?.[0]?.value?.statuses) {
      return 'statuses';
    }

    return 'empty';
  }

  function inboundContactWaIds(body: unknown): string[] {
    const root = body as {
      entry?: Array<{
        changes?: Array<{
          value?: {
            messages?: Array<{ from?: string }>;
            contacts?: Array<{ wa_id?: string }>;
          };
        }>;
      }>;
    };
    const value = root?.entry?.[0]?.changes?.[0]?.value;
    const ids: string[] = [];
    const from = value?.messages?.[0]?.from;
    if (from) {
      ids.push(from);
    }
    const waId = value?.contacts?.[0]?.wa_id;
    if (waId) {
      ids.push(waId);
    }
    return ids;
  }

  async function respondAfterClientHandlers(
    req: Request,
    res: Response,
    collector: ReturnType<typeof createOutboundSendCollector>,
    statusCode: number = 200,
  ): Promise<void> {
    // Drain in-handler / fire-and-forget sends, then wait until outbound is
    // quiet (or the caller disconnects — Whatomate HTTP client timeout).
    // Does not add WhatsApp delivery latency — only delays the JSON response.
    await flushOutboundHandlers(collector);
    await waitForOutboundQuiescence(collector, { req });
    if (!res.headersSent && !res.writableEnded) {
      res.status(statusCode).json({
        success: true,
        sent_messages: collector.sentBodies,
      });
    }
  }

  async function runClientWebhook(
    req: Request,
    res: Response,
    process: () => 'handled' | 'statuses' | 'empty' | 'invalid',
  ): Promise<void> {
    const collector = createOutboundSendCollector();
    const endCapture = beginActiveOutboundCapture(
      inboundContactWaIds(req.body),
      collector,
    );
    try {
      await outboundSendALS.run(collector, async () => {
        const outcome = process();
        if (outcome === 'invalid') {
          res.sendStatus(400);
          return;
        }
        if (outcome === 'statuses') {
          await flushOutboundHandlers(collector);
          res.status(202).json({
            success: true,
            sent_messages: collector.sentBodies,
          });
          return;
        }
        await respondAfterClientHandlers(req, res, collector);
      });
    } finally {
      endCapture();
    }
  }

  app.post(webhookPath, async (req, res) => {
    const fromMeta = isMetaWebhookRequest(req);

    // Cloud Server / Node relay: unwrap then process the inner Meta payload.
    if (req.body?.whatsapp_webhook_payload) {
      const inner = req.body.whatsapp_webhook_payload;
      const hasMessage = !!inner?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
      const wrappedField = inner?.entry?.[0]?.changes?.[0]?.field;
      const hasField = !!(
        wrappedField
        && (GROUP_WEBHOOK_FIELDS.has(wrappedField) || wrappedField === PubSubEvents.calls)
      );

      if (!hasMessage && !hasField) {
        if (fromMeta) {
          res.sendStatus(200);
          return;
        }
        res.status(200).json({ success: true, sent_messages: [] });
        return;
      }

      req.body = inner;

      if (fromMeta) {
        processWebhookBody(req);
        res.sendStatus(200);
        return;
      }

      await runClientWebhook(req, res, () => processWebhookBody(req));
      return;
    }

    if (fromMeta) {
      // Meta wants a fast empty 200 ACK; do not await bot handlers or attach bodies.
      const outcome = processWebhookBody(req);
      if (outcome === 'invalid') {
        res.sendStatus(400);
        return;
      }
      if (outcome === 'statuses') {
        res.sendStatus(202);
        return;
      }
      res.sendStatus(200);
      return;
    }

    // Non-Meta client (Node app, etc.): await handlers and return sent Graph bodies.
    await runClientWebhook(req, res, () => processWebhookBody(req));
  });

  if (options?.app) {
    resolve({ app });
    return;
  }

  const port = process.env.PORT || options?.port || 3000;
  const server = app.listen(port, () => {
    // eslint-disable-next-line no-console
    console.log(`🚀 Server running on port ${port}...`);
    resolve({ server, app });
  });
});
