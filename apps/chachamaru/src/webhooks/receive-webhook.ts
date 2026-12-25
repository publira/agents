import {
  verifyWebhookDelivery,
  WebhookVerificationError,
} from "@publira/github";
import type { GitHubApp, WebhookDelivery } from "@publira/github";
import { z } from "zod";

import {
  log as defaultLog,
  loggableFailure,
  withFields,
} from "#runtime/log.ts";
import type { Log, LogFields } from "#runtime/log.ts";

/** What a handler gets beside the delivery. */
export interface WebhookContext {
  app: GitHubApp;
  log: Log;
}

/**
 * Handles one event. GitHub can deliver an event more than once, a failed
 * delivery can be redelivered, and a handler that failed is run again, so a
 * handler must be safe to run again: it checks what is already in place
 * before it writes, as the `ensure*` and `commitToBranch` helpers of
 * `@publira/github` do. It logs what it could not do and then throws it, so
 * that whatever runs it knows to run it again.
 */
export type WebhookHandler = (
  delivery: WebhookDelivery,
  context: WebhookContext
) => Promise<void>;

/** Handlers by event name, such as `pull_request`. */
export type WebhookHandlers<THandler extends WebhookHandler = WebhookHandler> =
  Readonly<Record<string, THandler>>;

/**
 * A payload lacks what a handler reads of it. No other attempt changes that,
 * so the handler is not run again.
 */
export class WebhookPayloadError extends Error {
  override name = "WebhookPayloadError";
}

/**
 * A handler that names what it reads of a payload, so that it can run later
 * from that alone, with the rest of the payload stored nowhere.
 */
export interface SelectiveWebhookHandler extends WebhookHandler {
  /**
   * The delivery with nothing of its payload but what the handler reads. It
   * throws a `WebhookPayloadError` for a payload that lacks any of that.
   */
  select: (delivery: WebhookDelivery) => WebhookDelivery;
}

/**
 * Makes a handler of the schema of what it reads and what it does with that.
 * The handler takes a whole delivery as well as one that `select` returned,
 * so the schema has to accept what it returns itself, which Zod's objects,
 * coercions, and defaults do.
 */
export const defineWebhookHandler = <TSchema extends z.ZodType>(
  schema: TSchema,
  handle: (payload: z.output<TSchema>, context: WebhookContext) => Promise<void>
): SelectiveWebhookHandler => {
  const read = ({ payload }: WebhookDelivery): z.output<TSchema> => {
    const result = schema.safeParse(payload);

    if (!result.success) {
      // The issues name the fields, not their values.
      const problems = result.error.issues.map(
        ({ message, path }) => `${path.join(".")} ${message}`
      );

      throw new WebhookPayloadError(
        `The payload does not parse: ${problems.join("; ")}`
      );
    }

    return result.data;
  };

  return Object.assign(
    async (delivery: WebhookDelivery, context: WebhookContext) => {
      await handle(read(delivery), context);
    },
    {
      select: (delivery: WebhookDelivery): WebhookDelivery => ({
        ...delivery,
        payload: read(delivery),
      }),
    }
  );
};

/**
 * Sets of handlers, each under the name its step and its lines in the log
 * carry.
 */
export type WebhookHandlerSets = Readonly<
  Record<string, WebhookHandlers<SelectiveWebhookHandler>>
>;

/** One handler to run as a step, and the delivery as it reads it. */
export interface WebhookStep {
  /** The name of the handler's set. */
  handler: string;
  /** The delivery with nothing of its payload but what the handler reads. */
  delivery: WebhookDelivery;
}

/**
 * Joins sets of handlers into one. The handlers that several sets have for
 * the same event all run, each whether or not another fails; the first
 * failure is passed on once they are done.
 */
export const combineWebhookHandlers = (
  ...sets: readonly WebhookHandlers[]
): WebhookHandlers => {
  const byEvent = new Map<string, WebhookHandler[]>();

  for (const handlers of sets) {
    for (const [name, handler] of Object.entries(handlers)) {
      byEvent.set(name, [...(byEvent.get(name) ?? []), handler]);
    }
  }

  return Object.fromEntries(
    [...byEvent].map(([name, handlers]): [string, WebhookHandler] => [
      name,
      async (delivery, context) => {
        const results = await Promise.allSettled(
          handlers.map((handler) => handler(delivery, context))
        );

        const failed = results.find((result) => result.status === "rejected");

        if (failed !== undefined) {
          throw failed.reason;
        }
      },
    ])
  );
};

export interface ReceiveWebhookOptions {
  /** `undefined` when the GitHub App is not configured. */
  app: GitHubApp | undefined;
  webhookSecret: string | undefined;
  /** The handlers that run in the request's own function, after the answer. */
  handlers: WebhookHandlers;
  /**
   * The handlers that run as the steps of a workflow, which tries a failed
   * one again, and what starts it. Without it, only `handlers` run.
   */
  workflow?: {
    handlers: WebhookHandlerSets;
    /** Starts the workflow that runs the steps, and returns its run's ID. */
    start: (steps: readonly WebhookStep[]) => Promise<string>;
  };
  /** Keeps the handler running after the response is sent. */
  waitUntil: (task: Promise<unknown>) => void;
  log?: Log;
}

// Only what identifies a delivery in the logs.
const payloadSummary = z.object({
  action: z.string().optional(),
  installation: z.object({ id: z.number() }).optional(),
  repository: z.object({ full_name: z.string() }).optional(),
});

const summarize = ({ id, name, payload }: WebhookDelivery): LogFields => {
  const { data } = payloadSummary.safeParse(payload);

  return {
    action: data?.action,
    delivery: id,
    event: name,
    installation: data?.installation?.id,
    repository: data?.repository?.full_name,
  };
};

// An event's name comes from the request, so an inherited property is not a
// handler.
const handlerOf = <THandler extends WebhookHandler>(
  handlers: WebhookHandlers<THandler>,
  event: string
): THandler | undefined =>
  Object.hasOwn(handlers, event) ? handlers[event] : undefined;

/**
 * Answers a GitHub webhook request. It verifies the signature, hands the
 * event to its handlers, and answers at once: GitHub gives up on a delivery
 * after 10 seconds.
 *
 * The handlers of `workflow` run as the steps of a workflow that is started
 * before the answer, with what each reads of the payload. A delivery whose
 * workflow cannot be started is answered with an error, so that GitHub
 * records it as failed and nothing of it runs. The other handlers run in the
 * background of the request, which nothing tries again.
 */
export const receiveWebhook = async (
  request: Request,
  {
    app,
    webhookSecret,
    handlers,
    workflow,
    waitUntil,
    log = defaultLog,
  }: ReceiveWebhookOptions
): Promise<Response> => {
  if (app === undefined || webhookSecret === undefined) {
    log("error", "Webhook received, but the GitHub App is not configured");

    return new Response("The GitHub App is not configured\n", {
      status: 503,
    });
  }

  let delivery: WebhookDelivery;

  try {
    delivery = await verifyWebhookDelivery({
      body: await request.text(),
      headers: request.headers,
      secret: webhookSecret,
    });
  } catch (error) {
    if (!(error instanceof WebhookVerificationError)) {
      throw error;
    }

    log("warn", "Webhook rejected", {
      delivery: request.headers.get("x-github-delivery"),
      reason: error.message,
    });

    return new Response(`${error.message}\n`, { status: 401 });
  }

  const fields = summarize(delivery);
  const handler = handlerOf(handlers, delivery.name);

  const stepHandlers = Object.entries(workflow?.handlers ?? {}).flatMap(
    ([name, set]) => {
      const stepHandler = handlerOf(set, delivery.name);

      return stepHandler === undefined ? [] : [{ name, stepHandler }];
    }
  );

  if (handler === undefined && stepHandlers.length === 0) {
    log("info", "Webhook ignored: no handler for the event", fields);

    return new Response(null, { status: 204 });
  }

  log("info", "Webhook accepted", fields);

  const steps: WebhookStep[] = [];

  for (const { name, stepHandler } of stepHandlers) {
    try {
      steps.push({ delivery: stepHandler.select(delivery), handler: name });
    } catch (error) {
      if (!(error instanceof WebhookPayloadError)) {
        throw error;
      }

      // No other attempt would read more of the payload, so the handler is
      // left out and the others still run.
      log("error", "Webhook handler failed", {
        ...fields,
        error: error.message,
        handler: name,
      });
    }
  }

  if (workflow !== undefined && steps.length > 0) {
    try {
      const workflowRun = await workflow.start(steps);

      log("info", "Webhook workflow started", {
        ...fields,
        handlers: steps.map((step) => step.handler),
        workflowRun,
      });
    } catch (error) {
      log("error", "Webhook workflow failed to start", {
        ...fields,
        ...loggableFailure.safeParse(error).data,
      });

      return new Response("The delivery could not be taken up\n", {
        status: 500,
      });
    }
  }

  if (handler !== undefined) {
    const handle = async () => {
      try {
        // The handler's lines name the delivery they come from.
        await handler(delivery, {
          app,
          log: withFields(log, { delivery: delivery.id, event: delivery.name }),
        });
        log("info", "Webhook handled", fields);
      } catch (error) {
        log("error", "Webhook handler failed", {
          ...fields,
          ...loggableFailure.safeParse(error).data,
        });
      }
    };

    waitUntil(handle());
  }

  return new Response(null, { status: 202 });
};
