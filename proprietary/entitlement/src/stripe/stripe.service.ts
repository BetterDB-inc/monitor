import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import { PrismaService } from '../prisma/prisma.service';
import type { Prisma, Subscription } from '@prisma/client';
import { Tier, SubscriptionStatus } from '@betterdb/shared';
import { randomBytes } from 'crypto';

const MAX_KEY_GENERATION_ATTEMPTS = 5;

/** Stripe is asked while the locks are held, which can outlast Prisma's default of 5 s. */
const LOCKED_TRANSACTION = { maxWait: 10_000, timeout: 20_000 };

/** Statuses in which a subscription entitles its customer to a working license. */
const ENTITLED_STATUSES = [SubscriptionStatus.active, SubscriptionStatus.trialing];

function isEntitled(status: string): boolean {
  return ENTITLED_STATUSES.some((entitled) => entitled === status);
}

@Injectable()
export class StripeService {
  private readonly logger = new Logger(StripeService.name);
  private readonly stripe: Stripe;
  private readonly webhookSecret: string;

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    const apiKey = this.config.get<string>('STRIPE_SECRET_KEY');
    if (!apiKey) {
      this.logger.warn('STRIPE_SECRET_KEY not set - Stripe integration disabled');
    }
    this.stripe = new Stripe(apiKey || 'sk_test_placeholder');
    this.webhookSecret = this.config.get<string>('STRIPE_WEBHOOK_SECRET', '');
  }

  constructEvent(payload: string | Buffer, signature: string): Stripe.Event {
    // Stripe's library accepts an empty secret, and anyone can sign with that.
    if (!this.webhookSecret) {
      throw new Error('STRIPE_WEBHOOK_SECRET is not set');
    }
    return this.stripe.webhooks.constructEvent(payload, signature, this.webhookSecret);
  }

  async handleCheckoutCompleted(session: Stripe.Checkout.Session, eventId: string) {
    const customerId = session.customer as string;
    const subscriptionId = session.subscription as string;

    // Looked up by subscription, not by event: later events overwrite the stored event id.
    const existing = await this.prisma.subscription.findUnique({
      where: { stripeSubscriptionId: subscriptionId },
    });

    if (existing) {
      this.logger.debug(`Subscription ${subscriptionId} already processed, skipping`);
      return;
    }

    const stripeCustomer = await this.stripe.customers.retrieve(customerId);
    if (stripeCustomer.deleted) {
      this.logger.error(`Customer ${customerId} was deleted`);
      return;
    }

    const email = stripeCustomer.email!.trim().toLowerCase();

    let customer = await this.prisma.customer.findUnique({
      where: { stripeId: customerId },
    });

    if (!customer) {
      // A self-serve registrant already has a customer row (by email, no
      // stripeId). With the LOWER(email) unique index, blindly creating a new
      // row here would hit a constraint violation and fail the webhook — so
      // adopt the existing customer and attach the Stripe id instead.
      const existingByEmail = await this.prisma.customer.findFirst({ where: { email } });
      if (existingByEmail) {
        customer = await this.prisma.customer.update({
          where: { id: existingByEmail.id },
          data: { stripeId: customerId, name: stripeCustomer.name ?? existingByEmail.name },
        });
        this.logger.log(`Linked Stripe id to existing customer: ${customer.id}`);
      } else {
        customer = await this.prisma.customer.create({
          data: { email, name: stripeCustomer.name, stripeId: customerId },
        });
        this.logger.log(`Created customer: ${customer.id}`);
      }
    }

    const licenseKey = await this.generateUniqueLicenseKey();
    const ownerId = customer.id;

    // Together or not at all: with the subscription stored and the license missing,
    // Stripe's retry would be skipped above and the customer would pay for nothing.
    await this.withSubscriptionLock(subscriptionId, async (tx) => {
      await this.lock(tx, `customer:${ownerId}`);
      // Read under the lock: an update that came too early to find the subscription was
      // dropped, so this has to see the state it reported.
      const subscription = await this.stripe.subscriptions.retrieve(subscriptionId);
      const item = subscription.items.data[0];
      const tier = this.getTierFromPriceId(item.price.id);
      const entitled = isEntitled(subscription.status);

      const created = await tx.subscription.create({
        data: {
          customerId: ownerId,
          stripeSubscriptionId: subscriptionId,
          stripePriceId: item.price.id,
          stripeEventId: eventId,
          tier,
          status: subscription.status as SubscriptionStatus,
          currentPeriodStart: new Date(item.current_period_start * 1000),
          currentPeriodEnd: new Date(item.current_period_end * 1000),
          cancelAtPeriodEnd: subscription.cancel_at_period_end,
        },
      });
      await tx.license.create({
        data: {
          key: licenseKey,
          customerId: ownerId,
          tier,
          instanceLimit: 999999, // No limits for self-hosted
          active: entitled,
          suspendedBySubscriptionId: entitled ? null : created.id,
        },
      });
    });

    this.logger.log(`Created license for ${customer.email}: ${licenseKey.substring(0, 8)}...`);
  }

  async handleSubscriptionUpdated(subscription: Stripe.Subscription, eventId: string) {
    // Stripe does not deliver events in order, so this one may describe an older state.
    await this.syncSubscription(subscription.id, eventId, () =>
      this.stripe.subscriptions.retrieve(subscription.id),
    );
  }

  async handleSubscriptionDeleted(subscription: Stripe.Subscription, eventId: string) {
    await this.syncSubscription(subscription.id, eventId, async () => subscription);
  }

  /**
   * Runs `run` in a transaction that no other event of this subscription can overlap.
   * The subscription is locked by its Stripe id because it may not be stored yet.
   */
  private withSubscriptionLock(
    stripeSubscriptionId: string,
    run: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<void> {
    return this.prisma.$transaction(async (tx) => {
      await this.lock(tx, `subscription:${stripeSubscriptionId}`);
      await run(tx);
    }, LOCKED_TRANSACTION);
  }

  /** Held until the transaction ends. Always the subscription first, then its customer. */
  private async lock(tx: Prisma.TransactionClient, key: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`betterdb.stripe:${key}`}))`;
  }

  /** The stored subscription, or null when it is unknown or this event was already applied. */
  private async findUnprocessed(
    tx: Prisma.TransactionClient,
    stripeSubscriptionId: string,
    eventId: string,
  ): Promise<Subscription | null> {
    const dbSub = await tx.subscription.findUnique({ where: { stripeSubscriptionId } });

    if (!dbSub) {
      this.logger.error(`Subscription not found: ${stripeSubscriptionId}`);
      return null;
    }
    if (dbSub.stripeEventId === eventId) {
      this.logger.debug(`Event ${eventId} already processed, skipping`);
      return null;
    }
    return dbSub;
  }

  /**
   * Stores the state Stripe reports and makes the customer's licenses follow it, in one step.
   * Both states are read under the locks, so a slow event cannot overwrite a newer one. The
   * customer is locked too, because their other subscriptions decide about the same licenses.
   */
  private async syncSubscription(
    stripeSubscriptionId: string,
    eventId: string,
    readCurrent: () => Promise<Stripe.Subscription>,
  ) {
    await this.withSubscriptionLock(stripeSubscriptionId, async (tx) => {
      const dbSub = await this.findUnprocessed(tx, stripeSubscriptionId, eventId);
      if (!dbSub) {
        return;
      }
      await this.lock(tx, `customer:${dbSub.customerId}`);

      const current = await readCurrent();
      const item = current.items.data[0];
      // A price that is not configured says nothing about the tier, so the customer keeps theirs.
      const tier = this.findTier(item.price.id) ?? (dbSub.tier as Tier);

      await tx.subscription.update({
        where: { id: dbSub.id },
        data: {
          tier,
          status: current.status as SubscriptionStatus,
          stripePriceId: item.price.id,
          currentPeriodStart: new Date(item.current_period_start * 1000),
          currentPeriodEnd: new Date(item.current_period_end * 1000),
          cancelAtPeriodEnd: current.cancel_at_period_end,
          stripeEventId: eventId,
        },
      });

      if (tier !== dbSub.tier) {
        // Paid licenses have no expiry; self-serve ones do and are not part of the plan.
        await tx.license.updateMany({
          where: { customerId: dbSub.customerId, tier: dbSub.tier, expiresAt: null },
          data: { tier },
        });
        this.logger.log(`Subscription ${current.id} changed from ${dbSub.tier} to ${tier}`);
      }

      if (isEntitled(current.status)) {
        await this.resumeLicenses(tx, dbSub, tier);
      } else {
        await this.suspendLicenses(tx, dbSub, tier);
      }
    });
  }

  /**
   * Turns back on what this subscription suspended, and nothing an admin deactivated.
   * `sub` is the stored row from before this event, `tier` the one it has now.
   */
  private async resumeLicenses(tx: Prisma.TransactionClient, sub: Subscription, tier: Tier) {
    const resumed = { active: true, suspendedBySubscriptionId: null };
    let { count } = await tx.license.updateMany({
      where: { suspendedBySubscriptionId: sub.id },
      data: resumed,
    });

    // Of two plans of one tier, the last to lapse suspends the licenses of both. If the
    // other one is paid first, it has suspended nothing itself and must take them over.
    if (!isEntitled(sub.status)) {
      const paid = { customerId: sub.customerId, tier, expiresAt: null };
      const working = await tx.license.findFirst({ where: { ...paid, active: true } });
      if (!working) {
        const takenOver = await tx.license.updateMany({
          where: { ...paid, suspendedBySubscriptionId: { not: null } },
          data: resumed,
        });
        count += takenOver.count;
      }
    }

    if (count > 0) {
      this.logger.log(`Reactivated ${count} license(s) for customer ${sub.customerId}`);
    }
  }

  /**
   * Turns licenses off when a subscription is no longer paid for: all of the customer's, or
   * only the paid ones of this tier while another subscription is still paid for.
   */
  private async suspendLicenses(tx: Prisma.TransactionClient, sub: Subscription, tier: Tier) {
    const stillPaid = await tx.subscription.findMany({
      where: {
        customerId: sub.customerId,
        id: { not: sub.id },
        status: { in: ENTITLED_STATUSES },
      },
    });
    if (stillPaid.some((other) => other.tier === tier)) {
      return;
    }

    const { count } = await tx.license.updateMany({
      where: {
        customerId: sub.customerId,
        active: true,
        ...(stillPaid.length > 0 ? { tier, expiresAt: null } : {}),
      },
      data: { active: false, suspendedBySubscriptionId: sub.id },
    });
    if (count > 0) {
      this.logger.warn(`Suspended ${count} license(s) for customer ${sub.customerId}`);
    }
  }

  private getTierFromPriceId(priceId: string): Tier {
    const tier = this.findTier(priceId);
    if (tier) return tier;

    this.logger.warn(`Unknown price ID: ${priceId}, defaulting to pro`);
    return Tier.pro;
  }

  private findTier(priceId: string): Tier | null {
    const proPrices = (this.config.get<string>('STRIPE_PRO_PRICE_IDS') || '').split(',');
    const enterprisePrices = (this.config.get<string>('STRIPE_ENTERPRISE_PRICE_IDS') || '').split(',');

    if (proPrices.includes(priceId)) return Tier.pro;
    if (enterprisePrices.includes(priceId)) return Tier.enterprise;
    return null;
  }

  private async generateUniqueLicenseKey(): Promise<string> {
    for (let attempt = 0; attempt < MAX_KEY_GENERATION_ATTEMPTS; attempt++) {
      const key = this.generateLicenseKey();
      const existing = await this.prisma.license.findUnique({ where: { key } });

      if (!existing) {
        return key;
      }

      this.logger.warn(`License key collision detected, retrying (attempt ${attempt + 1})`);
    }

    throw new Error('Failed to generate unique license key after maximum attempts');
  }

  private generateLicenseKey(): string {
    const prefix = 'btdb';
    const random = randomBytes(16).toString('hex');
    return `${prefix}_${random}`;
  }
}
