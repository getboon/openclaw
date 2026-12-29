// Gateway Protocol schema module defines protocol validation shapes.
import { Type } from "typebox";
import { closedObject } from "./closed-object.js";
import { NonEmptyString } from "./primitives.js";

/**
 * Cron delivery, failure-alert, and run-delivery-trace schemas.
 *
 * These contracts describe how a cron run's output is routed to a channel,
 * how repeated failures are announced, and how delivery attempts are traced.
 */

/** Trimmed non-blank string primitive; shared with cron pacing bounds. */
export const NonBlankString = Type.String({ minLength: 1, pattern: "\\S" });

/** Whether a cron run's output delivery attempt succeeded, failed, or was never requested. */
export const CronDeliveryStatusSchema = Type.Union([
  Type.Literal("delivered"),
  Type.Literal("not-delivered"),
  Type.Literal("unknown"),
  Type.Literal("not-requested"),
]);

const CronAnnounceChannelSchema = Type.Union([Type.Literal("last"), NonBlankString]);

/** Failure alert policy for repeated cron run failures. */
export const CronFailureAlertSchema = closedObject({
  after: Type.Optional(Type.Integer({ minimum: 1 })),
  channel: Type.Optional(CronAnnounceChannelSchema),
  to: Type.Optional(NonBlankString),
  cooldownMs: Type.Optional(Type.Integer({ minimum: 0 })),
  includeSkipped: Type.Optional(Type.Boolean()),
  mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook")])),
  accountId: Type.Optional(NonEmptyString),
});

export const CronFailureAlertPatchSchema = closedObject({
  after: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Null()])),
  channel: Type.Optional(Type.Union([CronAnnounceChannelSchema, Type.Null()])),
  to: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
  cooldownMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
  includeSkipped: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
  mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook"), Type.Null()])),
  accountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
});

/** Delivery destination used when failure alerts need a separate target. */
const CronFailureDestinationSchema = closedObject({
  channel: Type.Optional(CronAnnounceChannelSchema),
  to: Type.Optional(NonBlankString),
  accountId: Type.Optional(NonEmptyString),
  mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook")])),
});

const CronFailureDestinationPatchSchema = closedObject({
  channel: Type.Optional(Type.Union([CronAnnounceChannelSchema, Type.Null()])),
  to: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
  accountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  mode: Type.Optional(Type.Union([Type.Literal("announce"), Type.Literal("webhook"), Type.Null()])),
});

const CronCompletionDestinationSchema = closedObject({
  mode: Type.Literal("webhook"),
  to: NonBlankString,
});

/** Reply-style override for a cron completion send. */
export const CronReplyStyleSchema = Type.Union([Type.Literal("thread"), Type.Literal("top-level")]);

// The originating channel/target captured at job creation, carried so delivery
// resolution can pin the origin instead of contaminated shared-session lastChannel/lastTo. Additive
// optional fields; jobs created before this stay valid without them.
const CronTurnSourceProperties = {
  turnSourceChannel: Type.Optional(NonBlankString),
  turnSourceTo: Type.Optional(NonBlankString),
  turnSourceAccountId: Type.Optional(NonEmptyString),
  turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
};

const CronTurnSourcePatchProperties = {
  turnSourceChannel: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
  turnSourceTo: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
  turnSourceAccountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  turnSourceThreadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
};

const CronDeliverySharedProperties = {
  channel: Type.Optional(CronAnnounceChannelSchema),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  replyStyle: Type.Optional(CronReplyStyleSchema),
  accountId: Type.Optional(NonEmptyString),
  bestEffort: Type.Optional(Type.Boolean()),
  failureDestination: Type.Optional(CronFailureDestinationSchema),
  ...CronTurnSourceProperties,
};

const CronDeliveryPatchSharedProperties = {
  channel: Type.Optional(Type.Union([CronAnnounceChannelSchema, Type.Null()])),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number(), Type.Null()])),
  replyStyle: Type.Optional(Type.Union([CronReplyStyleSchema, Type.Null()])),
  accountId: Type.Optional(Type.Union([NonEmptyString, Type.Null()])),
  bestEffort: Type.Optional(Type.Boolean()),
  failureDestination: Type.Optional(Type.Union([CronFailureDestinationPatchSchema, Type.Null()])),
  ...CronTurnSourcePatchProperties,
};

const CronDeliveryNoopSchema = closedObject({
  mode: Type.Literal("none"),
  ...CronDeliverySharedProperties,
  to: Type.Optional(NonBlankString),
});

const CronDeliveryAnnounceSchema = closedObject({
  mode: Type.Literal("announce"),
  ...CronDeliverySharedProperties,
  completionDestination: Type.Optional(CronCompletionDestinationSchema),
  to: Type.Optional(NonBlankString),
});

const CronDeliveryWebhookSchema = closedObject({
  mode: Type.Literal("webhook"),
  ...CronDeliverySharedProperties,
  to: NonBlankString,
});

/** Delivery policy for cron run output. */
export const CronDeliverySchema = Type.Union([
  CronDeliveryNoopSchema,
  CronDeliveryAnnounceSchema,
  CronDeliveryWebhookSchema,
]);

/** Patch shape for cron delivery policy updates. */
export const CronDeliveryPatchSchema = closedObject({
  mode: Type.Optional(
    Type.Union([Type.Literal("none"), Type.Literal("announce"), Type.Literal("webhook")]),
  ),
  ...CronDeliveryPatchSharedProperties,
  completionDestination: Type.Optional(Type.Union([CronCompletionDestinationSchema, Type.Null()])),
  to: Type.Optional(Type.Union([NonBlankString, Type.Null()])),
});

export const CronFailureNotificationDeliverySchema = closedObject({
  delivered: Type.Optional(Type.Boolean()),
  status: CronDeliveryStatusSchema,
  error: Type.Optional(Type.String()),
});

const CronDeliveryTraceTargetProperties = {
  channel: Type.Optional(Type.String()),
  to: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  accountId: Type.Optional(Type.String()),
  threadId: Type.Optional(Type.Union([Type.String(), Type.Number()])),
  source: Type.Optional(Type.Union([Type.Literal("explicit"), Type.Literal("last")])),
};

export const CronDeliveryTraceSchema = closedObject({
  intended: Type.Optional(closedObject(CronDeliveryTraceTargetProperties)),
  resolved: Type.Optional(
    closedObject({
      ...CronDeliveryTraceTargetProperties,
      ok: Type.Boolean(),
      error: Type.Optional(Type.String()),
    }),
  ),
  messageToolSentTo: Type.Optional(
    Type.Array(
      closedObject({
        channel: Type.String(),
        to: Type.Optional(Type.String()),
        accountId: Type.Optional(Type.String()),
        threadId: Type.Optional(Type.String()),
      }),
    ),
  ),
  fallbackUsed: Type.Optional(Type.Boolean()),
  delivered: Type.Optional(Type.Boolean()),
});
