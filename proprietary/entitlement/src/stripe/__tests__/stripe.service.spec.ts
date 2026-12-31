import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import type { PrismaService } from '../../prisma/prisma.service';
import { StripeService } from '../stripe.service';

type Row = Record<string, unknown> & { id: string };

function matches(row: Row, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([field, wanted]) => {
    const value = row[field] ?? null;
    if (wanted !== null && typeof wanted === 'object') {
      const { in: allowed, not } = wanted as { in?: unknown[]; not?: unknown };
      return allowed ? allowed.includes(value) : value !== not;
    }
    return value === wanted;
  });
}

/** Just enough of Prisma to assert on rows instead of on calls, with rollback and advisory locks. */
class FakePrisma {
  tables: Record<string, Row[]> = { customer: [], subscription: [], license: [] };
  private nextId = 1;
  private readonly locks = new Map<string, Promise<void>>();

  readonly customer = this.table('customer');
  readonly subscription = this.table('subscription');
  readonly license = this.table('license');

  async $transaction<T>(run: (tx: this) => Promise<T>): Promise<T> {
    const before = structuredClone(this.tables);
    const releases: (() => void)[] = [];
    const tx = Object.assign(Object.create(this), {
      $executeRaw: async (_sql: TemplateStringsArray, key: string) => {
        const held = this.locks.get(key);
        this.locks.set(key, new Promise((release) => releases.push(release)));
        await held;
      },
    });
    try {
      return await run(tx);
    } catch (error) {
      this.tables = before;
      throw error;
    } finally {
      releases.forEach((release) => release());
    }
  }

  private table(name: string) {
    const rows = () => this.tables[name];
    // Copies, as Prisma returns them: a caller must not see later writes through an old row.
    const find = async ({ where }: { where: Record<string, unknown> }) =>
      structuredClone(rows().find((row) => matches(row, where)) ?? null);
    return {
      findUnique: find,
      findFirst: find,
      findMany: async ({ where }: { where: Record<string, unknown> }) =>
        structuredClone(rows().filter((row) => matches(row, where))),
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { ...data, id: `${name}-${this.nextId++}` };
        rows().push(row);
        return structuredClone(row);
      },
      update: async ({ where, data }: { where: Record<string, unknown>; data: object }) =>
        Object.assign(rows().find((row) => matches(row, where))!, data),
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
        const hits = rows().filter((row) => matches(row, where));
        hits.forEach((row) => Object.assign(row, data));
        return { count: hits.length };
      },
    };
  }
}

const CONFIG: Record<string, string> = {
  STRIPE_PRO_PRICE_IDS: 'price_pro',
  STRIPE_ENTERPRISE_PRICE_IDS: 'price_enterprise',
  STRIPE_WEBHOOK_SECRET: 'whsec_test',
};

const stripeSub = (id: string, status: string, price = 'price_pro') =>
  ({
    id,
    status,
    cancel_at_period_end: false,
    items: { data: [{ price: { id: price }, current_period_start: 1, current_period_end: 2 }] },
  }) as unknown as Stripe.Subscription;

describe('StripeService', () => {
  let prisma: FakePrisma;
  let service: StripeService;
  /** What Stripe's API answers, which can be newer than the event being handled. */
  let remote: Map<string, Stripe.Subscription>;
  let events: number;

  const build = (config: Record<string, string>) =>
    new StripeService(
      {
        get: (key: string, fallback?: string) => config[key] ?? fallback,
      } as unknown as ConfigService,
      prisma as unknown as PrismaService,
    );

  beforeEach(() => {
    prisma = new FakePrisma();
    service = build(CONFIG);
    remote = new Map();
    events = 0;
    (service as unknown as { stripe: unknown }).stripe = {
      customers: { retrieve: async (id: string) => ({ id, email: `${id}@example.com`, name: id }) },
      subscriptions: { retrieve: async (id: string) => remote.get(id) },
    };
  });

  const checkout = (
    customer: string,
    subscription: Stripe.Subscription,
    eventId = `evt_${events++}`,
  ) => {
    remote.set(subscription.id, subscription);
    return service.handleCheckoutCompleted(
      { customer, subscription: subscription.id } as unknown as Stripe.Checkout.Session,
      eventId,
    );
  };
  const update = (subscription: Stripe.Subscription) => {
    remote.set(subscription.id, subscription);
    return service.handleSubscriptionUpdated(subscription, `evt_${events++}`);
  };
  const cancel = (id: string, price?: string) =>
    service.handleSubscriptionDeleted(stripeSub(id, 'canceled', price), `evt_${events++}`);
  const licenses = () =>
    prisma.tables.license.map(({ tier, active }) => `${tier} ${active ? 'on' : 'off'}`);

  it('turns the license back on once a failed payment is settled', async () => {
    await checkout('anna', stripeSub('sub_1', 'active'));
    await update(stripeSub('sub_1', 'past_due'));
    expect(licenses()).toEqual(['pro off']);

    await update(stripeSub('sub_1', 'active'));
    expect(licenses()).toEqual(['pro on']);
  });

  it('leaves a license off that an admin deactivated', async () => {
    await checkout('anna', stripeSub('sub_1', 'active'));
    await prisma.license.create({
      data: { key: 'leaked', customerId: prisma.tables.customer[0].id, tier: 'pro', active: false },
    });
    await update(stripeSub('sub_1', 'past_due'));
    await update(stripeSub('sub_1', 'active'));
    expect(licenses()).toEqual(['pro on', 'pro off']);
  });

  it('moves the license to the tier the customer changed to', async () => {
    await checkout('ben', stripeSub('sub_1', 'active'));
    await update(stripeSub('sub_1', 'active', 'price_enterprise'));
    expect(licenses()).toEqual(['enterprise on']);

    await update(stripeSub('sub_1', 'active', 'price_pro'));
    expect(licenses()).toEqual(['pro on']);
  });

  it('keeps the tier when the new price is not configured', async () => {
    await checkout('ben', stripeSub('sub_1', 'active', 'price_enterprise'));
    await update(stripeSub('sub_1', 'active', 'price_enterprise_2027'));
    expect(licenses()).toEqual(['enterprise on']);
  });

  it('creates the license on a retry when the first attempt failed half way', async () => {
    const createLicense = prisma.license.create;
    prisma.license.create = vi.fn().mockRejectedValueOnce(new Error('connection lost'));
    await expect(checkout('cara', stripeSub('sub_1', 'active'), 'evt_checkout')).rejects.toThrow();

    prisma.license.create = createLicense;
    await checkout('cara', stripeSub('sub_1', 'active'), 'evt_checkout');
    expect(licenses()).toEqual(['pro on']);
  });

  it('creates one license when the checkout event is delivered again after an update', async () => {
    await checkout('cara', stripeSub('sub_1', 'active'), 'evt_checkout');
    await update(stripeSub('sub_1', 'active'));
    await checkout('cara', stripeSub('sub_1', 'active'), 'evt_checkout');
    expect(licenses()).toEqual(['pro on']);
  });

  it('only turns off the canceled plan while another one is paid for', async () => {
    await checkout('dan', stripeSub('sub_1', 'active'));
    await checkout('dan', stripeSub('sub_2', 'active', 'price_enterprise'));

    await cancel('sub_2', 'price_enterprise');
    expect(licenses()).toEqual(['pro on', 'enterprise off']);

    await cancel('sub_1');
    expect(licenses()).toEqual(['pro off', 'enterprise off']);
  });

  it('turns licenses back on when either of two lapsed plans of one tier is paid', async () => {
    await checkout('finn', stripeSub('sub_1', 'active'));
    await checkout('finn', stripeSub('sub_2', 'active'));
    await update(stripeSub('sub_1', 'past_due'));
    expect(licenses()).toEqual(['pro on', 'pro on']);
    await update(stripeSub('sub_2', 'past_due'));
    expect(licenses()).toEqual(['pro off', 'pro off']);

    await update(stripeSub('sub_1', 'active'));
    expect(licenses()).toEqual(['pro on', 'pro on']);
  });

  it('does not bring back the license of an old canceled plan with a new one', async () => {
    await checkout('gina', stripeSub('sub_1', 'active'));
    await cancel('sub_1');
    await checkout('gina', stripeSub('sub_2', 'active'));

    await update(stripeSub('sub_2', 'past_due'));
    await update(stripeSub('sub_2', 'active'));
    expect(licenses()).toEqual(['pro off', 'pro on']);
  });

  it('goes by the current state when events arrive out of order', async () => {
    await checkout('eve', stripeSub('sub_1', 'active'));
    await cancel('sub_1');
    remote.set('sub_1', stripeSub('sub_1', 'canceled'));

    await service.handleSubscriptionUpdated(stripeSub('sub_1', 'active'), 'evt_late');
    expect(licenses()).toEqual(['pro off']);
    expect(prisma.tables.subscription[0].status).toBe('canceled');
  });

  /** Makes Stripe answer the next request with the state it has now, but only on release. */
  const delayStripe = () => {
    const { subscriptions } = (service as unknown as { stripe: Stripe }).stripe;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const asked = new Promise<void>((resolve) => {
      vi.spyOn(subscriptions, 'retrieve').mockImplementationOnce((async (id: string) => {
        const answer = remote.get(id);
        resolve();
        await released;
        return answer;
      }) as never);
    });
    return { asked, release };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

  it('applies a payment that is reported while the checkout is still being stored', async () => {
    const stripe = delayStripe();
    const checkingOut = checkout('hana', stripeSub('sub_1', 'incomplete'));
    await stripe.asked;
    const paying = update(stripeSub('sub_1', 'active'));
    await settle();
    stripe.release();

    await Promise.all([checkingOut, paying]);
    expect(licenses()).toEqual(['pro on']);
  });

  it('keeps a canceled plan off when a slower update read it as active', async () => {
    await checkout('ivan', stripeSub('sub_1', 'active'));
    const stripe = delayStripe();
    const updating = update(stripeSub('sub_1', 'active'));
    await stripe.asked;
    const canceling = cancel('sub_1');
    await settle();
    stripe.release();

    await Promise.all([updating, canceling]);
    expect(licenses()).toEqual(['pro off']);
    expect(prisma.tables.subscription[0].status).toBe('canceled');
  });

  it('refuses every webhook when no signing secret is configured', () => {
    const payload = JSON.stringify({ id: 'evt_forged', type: 'customer.subscription.deleted' });
    const signature = new Stripe('sk_test').webhooks.generateTestHeaderString({
      payload,
      secret: '',
    });

    const unconfigured = build({ ...CONFIG, STRIPE_WEBHOOK_SECRET: '' });
    expect(() => unconfigured.constructEvent(payload, signature)).toThrow('STRIPE_WEBHOOK_SECRET');
  });
});
