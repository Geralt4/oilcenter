import { relations, sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { Availability } from '@/lib/availability';
import type { HazardInfo } from '@/lib/ghs';

/*
 * Conventions
 *  - money is stored as integer cents, VAT included (Greek B2C pricing)
 *  - timestamps are unix milliseconds (Date in JS)
 *  - weights are grams, volumes are millilitres
 */

const id = () => integer('id').primaryKey({ autoIncrement: true });
const createdAt = () =>
  integer('created_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date());
const updatedAt = () =>
  integer('updated_at', { mode: 'timestamp_ms' })
    .notNull()
    .$defaultFn(() => new Date())
    .$onUpdateFn(() => new Date());

// ─── Settings (key → JSON) ───────────────────────────────────────────────────
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).$type<unknown>().notNull(),
  updatedAt: updatedAt(),
});

// ─── Catalog ─────────────────────────────────────────────────────────────────
export const brands = sqliteTable(
  'brands',
  {
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    logoUrl: text('logo_url'),
    country: text('country'),
    isFeatured: integer('is_featured', { mode: 'boolean' }).notNull().default(false),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [uniqueIndex('brands_slug_uq').on(t.slug)],
);

export const categories = sqliteTable(
  'categories',
  {
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    parentId: integer('parent_id'),
    description: text('description'),
    /** key into the icon map in components/category-icon.tsx */
    icon: text('icon'),
    imageUrl: text('image_url'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [uniqueIndex('categories_slug_uq').on(t.slug), index('categories_parent_idx').on(t.parentId)],
);

export type BaseType = 'synthetic' | 'synthetic-technology' | 'semi-synthetic' | 'mineral';

export const products = sqliteTable(
  'products',
  {
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    brandId: integer('brand_id').references(() => brands.id, { onDelete: 'set null' }),
    categoryId: integer('category_id').references(() => categories.id, { onDelete: 'set null' }),
    shortDescription: text('short_description'),
    description: text('description'),
    /** SAE grade, e.g. "5W-30". Kept as a column because it is the #1 filter. */
    viscosity: text('viscosity'),
    baseType: text('base_type').$type<BaseType>(),
    /** ACEA / API / OEM approvals exactly as printed on the label. */
    specs: text('specs', { mode: 'json' }).$type<string[]>().notNull().default([]),
    /** Free-form extra attributes shown in the spec table: { "Χρώμα": "Κόκκινο" } */
    attributes: text('attributes', { mode: 'json' }).$type<Record<string, string>>().notNull().default({}),
    /** the pack's hazard labelling and safety data sheet (lib/ghs.ts). null = nobody has looked yet; shown only once confirmed */
    hazard: text('hazard', { mode: 'json' }).$type<HazardInfo>(),
    /** lower-cased, accent-stripped haystack. SQLite LIKE is not case-insensitive for Greek. */
    searchText: text('search_text').notNull().default(''),
    /** the owner's extra search words (synonyms customers type); folded into searchText on every save */
    keywords: text('keywords').notNull().default(''),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    isFeatured: integer('is_featured', { mode: 'boolean' }).notNull().default(false),
    metaTitle: text('meta_title'),
    metaDescription: text('meta_description'),
    /** never shown to customers; the seed uses it to flag data the owner should double-check */
    internalNotes: text('internal_notes'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('products_slug_uq').on(t.slug),
    index('products_brand_idx').on(t.brandId),
    index('products_category_idx').on(t.categoryId),
    index('products_viscosity_idx').on(t.viscosity),
    index('products_active_idx').on(t.isActive),
  ],
);

export const productImages = sqliteTable(
  'product_images',
  {
    id: id(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    alt: text('alt'),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [index('product_images_product_idx').on(t.productId)],
);

/** A purchasable pack size of a product (1L, 4L, 20L, 300ml…). Every product has at least one. */
export const variants = sqliteTable(
  'variants',
  {
    id: id(),
    productId: integer('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    sku: text('sku').notNull(),
    label: text('label').notNull(),
    volumeMl: integer('volume_ml'),
    priceCents: integer('price_cents').notNull(),
    /** "was" price; shown struck through when higher than priceCents */
    compareAtCents: integer('compare_at_cents'),
    stock: integer('stock').notNull().default(0),
    trackStock: integer('track_stock', { mode: 'boolean' }).notNull().default(true),
    /** set by hand (lib/availability.ts); counted stock at 0 overrides it */
    availability: text('availability').$type<Availability>().notNull().default('in_stock'),
    weightGrams: integer('weight_grams').notNull().default(0),
    /** EAN / GTIN printed under the barcode on the pack. Each pack size has its own. */
    barcode: text('barcode'),
    /** the manufacturer's own article number for this pack (Liqui Moly "3320", Motul "109471"). Skroutz matches products on it. */
    mpn: text('mpn'),
    imageUrl: text('image_url'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /**
     * Set when the owner removed a size that has price history or past orders: the row is kept (history stays attached) but is
     * never listed, sold or exported again. Always together with isActive = false. A size without history is deleted outright.
     */
    archivedAt: integer('archived_at', { mode: 'timestamp_ms' }),
    /** false until the shop owner has confirmed the price (seed data ships with placeholders) */
    priceVerified: integer('price_verified', { mode: 'boolean' }).notNull().default(false),
    sort: integer('sort').notNull().default(0),
  },
  (t) => [uniqueIndex('variants_sku_uq').on(t.sku), index('variants_product_idx').on(t.productId)],
);

export type PriceChangeSource = 'editor' | 'product' | 'csv' | 'skroutz';

/** Audit trail of price edits. Prices move every few days: the owner needs to see what changed, when, and what it was before. */
export const priceChanges = sqliteTable(
  'price_changes',
  {
    id: id(),
    variantId: integer('variant_id')
      .notNull()
      .references(() => variants.id, { onDelete: 'cascade' }),
    oldCents: integer('old_cents').notNull(),
    newCents: integer('new_cents').notNull(),
    source: text('source').$type<PriceChangeSource>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('price_changes_variant_idx').on(t.variantId), index('price_changes_created_idx').on(t.createdAt)],
);

// ─── Customers ───────────────────────────────────────────────────────────────
export const customers = sqliteTable(
  'customers',
  {
    id: id(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    firstName: text('first_name').notNull().default(''),
    lastName: text('last_name').notNull().default(''),
    phone: text('phone'),
    street: text('street'),
    city: text('city'),
    postalCode: text('postal_code'),
    region: text('region'),
    marketingOptIn: integer('marketing_opt_in', { mode: 'boolean' }).notNull().default(false),
    resetTokenHash: text('reset_token_hash'),
    resetTokenExpires: integer('reset_token_expires', { mode: 'timestamp_ms' }),
    /**
     * When the owner of the address proved it (activation link, or a password reset). NULL = registered but not activated:
     * such an account cannot sign in. Accounts that existed before activation was added were backfilled with created_at (0022).
     */
    emailVerifiedAt: integer('email_verified_at', { mode: 'timestamp_ms' }),
    /** sha256 of the single-use activation link token, and when it stops working (24 h) */
    verifyTokenHash: text('verify_token_hash'),
    verifyTokenExpires: integer('verify_token_expires', { mode: 'timestamp_ms' }),
    /** bumped on password change / reset so existing session cookies stop validating */
    tokenVersion: integer('token_version').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('customers_email_uq').on(t.email)],
);

export const adminUsers = sqliteTable(
  'admin_users',
  {
    id: id(),
    email: text('email').notNull(),
    passwordHash: text('password_hash').notNull(),
    name: text('name').notNull().default(''),
    lastLoginAt: integer('last_login_at', { mode: 'timestamp_ms' }),
    /** TOTP secret (base32). Set before confirmation, null = MFA not set up. */
    totpSecret: text('totp_secret'),
    /** when the owner confirmed a working authenticator; null = not enforced yet */
    totpConfirmedAt: integer('totp_confirmed_at', { mode: 'timestamp_ms' }),
    /** last accepted 30-second time step: a code is single-use even inside its validity window */
    totpLastStep: integer('totp_last_step'),
    /** bumped on password change so existing session cookies stop validating */
    tokenVersion: integer('token_version').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('admin_users_email_uq').on(t.email)],
);

// ─── Request / login throttling (persistent across restarts) ─────────────────
export const rateLimits = sqliteTable(
  'rate_limits',
  {
    /** sha256 of the logical key (IP, e-mail, account id) — raw addresses are never stored */
    key: text('key').primaryKey(),
    /** start of the current fixed window (unix ms) */
    windowStart: integer('window_start').notNull(),
    hits: integer('hits').notNull().default(0),
  },
  (t) => [index('rate_limits_window_idx').on(t.windowStart)],
);

// ─── Staged admin uploads (claimed by a save/import) ─────────────────────────
export const pendingUploads = sqliteTable(
  'pending_uploads',
  {
    token: text('token').primaryKey(),
    adminId: integer('admin_id').notNull(),
    kind: text('kind').$type<'photo' | 'sds' | 'price-csv' | 'code-csv'>().notNull(),
    originalName: text('original_name'),
    bytes: integer('bytes').notNull(),
    createdAt: createdAt(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    claimedAt: integer('claimed_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('pending_uploads_expiry_idx').on(t.expiresAt)],
);

// ─── Orders ──────────────────────────────────────────────────────────────────
export type OrderStatus = 'pending' | 'confirmed' | 'processing' | 'shipped' | 'ready_for_pickup' | 'completed' | 'cancelled';
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded';
export type PaymentMethod = 'cod' | 'bank_transfer' | 'card' | 'pay_in_store';
export type ShippingMethod = 'courier' | 'pickup';
export type DocType = 'receipt' | 'invoice';

export const orders = sqliteTable(
  'orders',
  {
    id: id(),
    /** human friendly, e.g. OC-10042 */
    number: text('number').notNull(),
    /** unguessable token that lets the buyer open their order page without logging in */
    accessToken: text('access_token').notNull(),
    status: text('status').$type<OrderStatus>().notNull().default('pending'),
    paymentStatus: text('payment_status').$type<PaymentStatus>().notNull().default('pending'),
    paymentMethod: text('payment_method').$type<PaymentMethod>().notNull(),
    shippingMethod: text('shipping_method').$type<ShippingMethod>().notNull(),

    customerId: integer('customer_id').references(() => customers.id, { onDelete: 'set null' }),
    email: text('email').notNull(),
    phone: text('phone').notNull(),
    firstName: text('first_name').notNull(),
    lastName: text('last_name').notNull(),

    street: text('street'),
    city: text('city'),
    postalCode: text('postal_code'),
    region: text('region'),
    country: text('country').notNull().default('GR'),
    notes: text('notes'),

    docType: text('doc_type').$type<DocType>().notNull().default('receipt'),
    companyName: text('company_name'),
    vatNumber: text('vat_number'),
    taxOffice: text('tax_office'),
    companyActivity: text('company_activity'),
    companyAddress: text('company_address'),

    subtotalCents: integer('subtotal_cents').notNull(),
    shippingCents: integer('shipping_cents').notNull().default(0),
    codFeeCents: integer('cod_fee_cents').notNull().default(0),
    discountCents: integer('discount_cents').notNull().default(0),
    totalCents: integer('total_cents').notNull(),
    vatRate: integer('vat_rate').notNull().default(24),
    couponCode: text('coupon_code'),
    /** the coupon by its immutable id: the code can be renamed later, the order must still find its coupon (cancel gives the use back) */
    couponId: integer('coupon_id').references(() => coupons.id, { onDelete: 'set null' }),
    totalWeightGrams: integer('total_weight_grams').notNull().default(0),

    trackingCarrier: text('tracking_carrier'),
    trackingNumber: text('tracking_number'),

    paymentProvider: text('payment_provider'),
    paymentRef: text('payment_ref'),
    /** the gateway's id of the transaction that was paid (Viva transactionId); the ref above is the latest attempt */
    paymentTransactionId: text('payment_transaction_id'),
    /** 'review' while a payment problem (wrong amount, double charge, late payment…) waits for the owner; cleared by hand */
    paymentFlag: text('payment_flag').$type<'review'>(),
    paidAt: integer('paid_at', { mode: 'timestamp_ms' }),

    /** placed while the shop was in demo mode; excluded from revenue stats */
    isTest: integer('is_test', { mode: 'boolean' }).notNull().default(false),
    /**
     * When the buyer received the goods (collected in the shop, or delivered by the courier): the 14-day withdrawal period
     * counts from this day (lib/withdrawals.ts). Entered by the owner; filled in by itself only when an order moves to
     * «Ολοκληρώθηκε» without one. NULL = not known (never guessed from updatedAt).
     */
    receivedAt: integer('received_at', { mode: 'timestamp_ms' }),
    /**
     * A withdrawal declaration that matched this order is still unresolved: no new card payment, no move towards shipping or
     * pickup, no automatic release (lib/withdrawals.ts). SQL default 0 so an older build can still insert orders.
     */
    withdrawalHold: integer('withdrawal_hold', { mode: 'boolean' }).notNull().default(false),
    /**
     * The buyer has been told that the WHOLE payment was refunded: the refund mail of the order page went out, or a declaration
     * resolved as «Επιστράφηκαν όλα τα χρήματα» queued its notice (lib/refund-mail.ts). Claimed by one conditional UPDATE, so
     * the two ways cannot both mail the same refund. A partial refund does not set it.
     */
    refundNotifiedAt: integer('refund_notified_at', { mode: 'timestamp_ms' }),
    adminNotes: text('admin_notes'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex('orders_number_uq').on(t.number),
    index('orders_created_idx').on(t.createdAt),
    index('orders_email_idx').on(t.email),
    index('orders_status_idx').on(t.status),
    index('orders_customer_idx').on(t.customerId),
  ],
);

/**
 * A payment the gateway says was made for a checkout we cannot match to any order. The money is real, so it is kept here
 * (and the shop is mailed) instead of only appearing in a log line.
 */
export const unmatchedPayments = sqliteTable(
  'unmatched_payments',
  {
    id: id(),
    provider: text('provider').notNull(),
    orderCode: text('order_code').notNull(),
    transactionId: text('transaction_id').notNull(),
    merchantTrns: text('merchant_trns'),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency'),
    createdAt: createdAt(),
    resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' }),
    note: text('note'),
  },
  (t) => [uniqueIndex('unmatched_payments_tx_uq').on(t.provider, t.transactionId)],
);

export type MailKind = 'order_confirmation' | 'order_paid_notice' | 'payment_alert' | 'unmatched_payment' | 'order_cancelled_notice' | 'order_expired_notice';

/**
 * Mails that follow a payment. A row is written in the SAME transaction as the payment (or the unmatched-payment row) it
 * belongs to, and sent afterwards; a crash, or a mail service that is down, leaves the row pending and it is tried again.
 * The e-mail text is built when it is sent, from the order as it is then. (DATA_DIR/outbox/*.html is something else: the
 * development fallback of sendMail when no mail service is configured.)
 */
export const mailOutbox = sqliteTable(
  'mail_outbox',
  {
    id: id(),
    kind: text('kind').$type<MailKind>().notNull(),
    orderId: integer('order_id').references(() => orders.id, { onDelete: 'cascade' }),
    unmatchedId: integer('unmatched_id').references(() => unmatchedPayments.id, { onDelete: 'cascade' }),
    /** the payment outcome that explains an alert (recordPayment's PaymentOutcome) */
    problem: text('problem'),
    createdAt: createdAt(),
    /** set while one process is sending it; a claim older than 10 minutes is taken as abandoned */
    claimedAt: integer('claimed_at', { mode: 'timestamp_ms' }),
    sentAt: integer('sent_at', { mode: 'timestamp_ms' }),
    /** after a failed attempt: not before this moment (back-off, see payments/mail-delivery.ts); NULL = due now */
    nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp_ms' }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    givenUpAt: integer('given_up_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('mail_outbox_pending_idx').on(t.sentAt, t.givenUpAt), index('mail_outbox_order_idx').on(t.orderId)],
);

/** 'processing': the buyer finished the checkout but a delayed payment method (SEPA…) has not settled yet */
export type PaymentAttemptStatus = 'created' | 'processing' | 'paid' | 'failed' | 'mismatch';

/**
 * Every gateway checkout opened for an order. A buyer can retry, and an older checkout stays payable for a while:
 * orders.paymentRef only remembers the latest, so a payment on an earlier attempt would find no order without this.
 */
export const paymentAttempts = sqliteTable(
  'payment_attempts',
  {
    id: id(),
    orderId: integer('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    provider: text('provider').notNull(),
    /** Viva order code / Stripe session id */
    ref: text('ref').notNull(),
    status: text('status').$type<PaymentAttemptStatus>().notNull().default('created'),
    transactionId: text('transaction_id'),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('payment_attempts_ref_uq').on(t.provider, t.ref), index('payment_attempts_order_idx').on(t.orderId)],
);

/** Line items are snapshots: they keep name/price even if the product later changes or is deleted. */
export const orderItems = sqliteTable(
  'order_items',
  {
    id: id(),
    orderId: integer('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    productId: integer('product_id'),
    variantId: integer('variant_id'),
    name: text('name').notNull(),
    variantLabel: text('variant_label').notNull(),
    sku: text('sku').notNull(),
    imageUrl: text('image_url'),
    slug: text('slug'),
    unitPriceCents: integer('unit_price_cents').notNull(),
    quantity: integer('quantity').notNull(),
    lineTotalCents: integer('line_total_cents').notNull(),
    weightGrams: integer('weight_grams').notNull().default(0),
    /** what the buyer was told when ordering; null on orders from before availability labels existed */
    availability: text('availability').$type<Availability>(),
    /**
     * whether placing the order took these units off counted stock, so a cancel returns exactly that (the size's stock
     * counting may have been switched on or off since); null on orders from before this was recorded
     */
    stockReserved: integer('stock_reserved', { mode: 'boolean' }),
  },
  (t) => [index('order_items_order_idx').on(t.orderId)],
);

export const orderEvents = sqliteTable(
  'order_events',
  {
    id: id(),
    orderId: integer('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'cascade' }),
    type: text('type').notNull(),
    message: text('message').notNull(),
    actor: text('actor').notNull().default('system'),
    createdAt: createdAt(),
  },
  (t) => [index('order_events_order_idx').on(t.orderId)],
);

// ─── Withdrawals (right of withdrawal, Art. 3za Law 2251/1994 / Art. 11a Directive 2011/83/EU) ─────────────
/** how the declaration was tied to an order: the order page link, the buyer's account, order number + e-mail, or not at all */
export type WithdrawalVerification = 'token' | 'account' | 'number_email' | 'none';
export type WithdrawalOutcome = 'refunded_full' | 'refunded_partial' | 'cancelled_unpaid' | 'not_eligible' | 'withdrawn_by_customer' | 'duplicate' | 'invalid';

/**
 * A withdrawal declaration, stored exactly as the buyer confirmed it. A legal record: never deleted with its order
 * (SET NULL), never refused, never changed after it was submitted except for the owner's resolution fields.
 */
export const withdrawals = sqliteTable(
  'withdrawals',
  {
    id: id(),
    /** W-0001; inserted as TMP-… and renamed from the id in the same transaction, like order numbers */
    reference: text('reference').notNull(),
    /** issued at the review step and signed with it (lib/withdrawals.ts): a replay of the confirmation finds this row */
    submissionKey: text('submission_key').notNull(),
    orderId: integer('order_id').references(() => orders.id, { onDelete: 'set null' }),
    verification: text('verification').$type<WithdrawalVerification>().notNull(),
    fullName: text('full_name').notNull(),
    email: text('email').notNull(),
    orderNumberGiven: text('order_number_given'),
    purchaseDescription: text('purchase_description'),
    note: text('note'),
    source: text('source').$type<'order_page' | 'public_form'>().notNull(),
    submittedAt: integer('submitted_at', { mode: 'timestamp_ms' }).notNull(),
    outcome: text('outcome').$type<WithdrawalOutcome>(),
    resolutionNote: text('resolution_note'),
    /** what was refunded, VAT included, for «Επιστράφηκαν όλα / μέρος των χρημάτων»; NULL for every other outcome (and a full refund with no order and no amount typed) */
    refundCents: integer('refund_cents'),
    resolvedBy: text('resolved_by'),
    resolvedAt: integer('resolved_at', { mode: 'timestamp_ms' }),
  },
  (t) => [
    uniqueIndex('withdrawals_reference_uq').on(t.reference),
    uniqueIndex('withdrawals_submission_key_uq').on(t.submissionKey),
    index('withdrawals_order_idx').on(t.orderId),
    index('withdrawals_open_idx').on(t.resolvedAt),
  ],
);

export type WithdrawalMailKind = 'receipt' | 'shop_notice' | 'owner_notice' | 'refund_notice';

/**
 * The mails of a withdrawal, kept apart from mail_outbox on purpose: the payment-mail sender (and an older build after a
 * rollback) never sees these rows. Same claim / back-off rules as mail_outbox (lib/withdrawal-mail.ts).
 */
export const withdrawalMails = sqliteTable(
  'withdrawal_mails',
  {
    id: id(),
    withdrawalId: integer('withdrawal_id')
      .notNull()
      .references(() => withdrawals.id, { onDelete: 'cascade' }),
    kind: text('kind').$type<WithdrawalMailKind>().notNull(),
    /** fixed when the row is written: the receipt goes to the address typed in the form, the owner notice to the order's */
    toEmail: text('to_email'),
    createdAt: createdAt(),
    claimedAt: integer('claimed_at', { mode: 'timestamp_ms' }),
    sentAt: integer('sent_at', { mode: 'timestamp_ms' }),
    nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp_ms' }),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    givenUpAt: integer('given_up_at', { mode: 'timestamp_ms' }),
  },
  (t) => [index('withdrawal_mails_pending_idx').on(t.sentAt, t.givenUpAt), index('withdrawal_mails_withdrawal_idx').on(t.withdrawalId)],
);

// ─── Marketing ───────────────────────────────────────────────────────────────
export type CouponType = 'percent' | 'fixed' | 'free_shipping';
export type SaleType = 'percent' | 'fixed';

/** what a coupon or a sale applies to; all three empty = everything. A category also covers its sub-categories. */
const targetColumns = () => ({
  productIds: text('product_ids', { mode: 'json' }).$type<number[]>().notNull().default(sql`'[]'`),
  brandIds: text('brand_ids', { mode: 'json' }).$type<number[]>().notNull().default(sql`'[]'`),
  categoryIds: text('category_ids', { mode: 'json' }).$type<number[]>().notNull().default(sql`'[]'`),
});

export const coupons = sqliteTable(
  'coupons',
  {
    id: id(),
    code: text('code').notNull(),
    type: text('type').$type<CouponType>().notNull(),
    /** percent (1–100) for 'percent', cents for 'fixed', ignored for 'free_shipping' */
    value: integer('value').notNull().default(0),
    minSubtotalCents: integer('min_subtotal_cents').notNull().default(0),
    maxUses: integer('max_uses'),
    usedCount: integer('used_count').notNull().default(0),
    startsAt: integer('starts_at', { mode: 'timestamp_ms' }),
    endsAt: integer('ends_at', { mode: 'timestamp_ms' }),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /** skip pack sizes that already show a "was" price (an automatic sale or a hand-set one) */
    excludeSaleItems: integer('exclude_sale_items', { mode: 'boolean' }).notNull().default(false),
    ...targetColumns(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('coupons_code_uq').on(t.code)],
);

/** Automatic discount on chosen products: the shop price drops, no code needed. */
export const sales = sqliteTable('sales', {
  id: id(),
  name: text('name').notNull(),
  type: text('type').$type<SaleType>().notNull(),
  /** percent (1–90) for 'percent', cents for 'fixed' */
  value: integer('value').notNull(),
  ...targetColumns(),
  startsAt: integer('starts_at', { mode: 'timestamp_ms' }),
  endsAt: integer('ends_at', { mode: 'timestamp_ms' }),
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  createdAt: createdAt(),
});

/** which form a message came from: the contact page, «Ποιο λάδι χρειάζεται το όχημά μου;», or the quote form for professionals */
export type EnquiryKind = 'contact' | 'oil-finder' | 'quote';

export const contactMessages = sqliteTable('contact_messages', {
  id: id(),
  kind: text('kind').$type<EnquiryKind>().notNull().default('contact'),
  name: text('name').notNull(),
  /** '' when the visitor left only a phone number (the vehicle form asks for the phone, the e-mail is optional) */
  email: text('email').notNull(),
  phone: text('phone'),
  subject: text('subject'),
  message: text('message').notNull(),
  /** the form's structured answers in display order: [["Μάρκα", "Toyota"], ["Μοντέλο", "Yaris"], …] */
  details: text('details', { mode: 'json' }).$type<Array<[string, string]>>(),
  isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
  createdAt: createdAt(),
});

/** People who asked to be told when online ordering opens (shown while it is closed). */
export const launchSignups = sqliteTable(
  'launch_signups',
  {
    id: id(),
    email: text('email').notNull(),
    createdAt: createdAt(),
    notifiedAt: integer('notified_at', { mode: 'timestamp_ms' }),
  },
  (t) => [uniqueIndex('launch_signups_email_uq').on(t.email)],
);

// ─── Statistics ──────────────────────────────────────────────────────────────
/**
 * Cookieless, aggregate site statistics: one counter per (day, kind, key) — "on 2026-10-03 the product page
 * motul-7100 was viewed 14 times". Nothing here describes an individual visitor.
 */
export const statCounters = sqliteTable(
  'stat_counters',
  {
    /** YYYY-MM-DD in Europe/Athens */
    day: text('day').notNull(),
    kind: text('kind').notNull(),
    key: text('key').notNull().default(''),
    count: integer('count').notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.day, t.kind, t.key] }), index('stat_counters_kind_idx').on(t.kind, t.day)],
);

/**
 * Salted hashes of today's visitors (IP + browser), kept only so that one person counts once per day.
 * The salt changes daily and yesterday's rows are deleted, so a hash can never be tied back to anyone.
 */
export const statVisitors = sqliteTable(
  'stat_visitors',
  {
    day: text('day').notNull(),
    hash: text('hash').notNull(),
  },
  (t) => [primaryKey({ columns: [t.day, t.hash] })],
);

// ─── Relations ───────────────────────────────────────────────────────────────
export const brandsRelations = relations(brands, ({ many }) => ({ products: many(products) }));

export const categoriesRelations = relations(categories, ({ many, one }) => ({
  products: many(products),
  parent: one(categories, { fields: [categories.parentId], references: [categories.id], relationName: 'tree' }),
  children: many(categories, { relationName: 'tree' }),
}));

export const productsRelations = relations(products, ({ one, many }) => ({
  brand: one(brands, { fields: [products.brandId], references: [brands.id] }),
  category: one(categories, { fields: [products.categoryId], references: [categories.id] }),
  images: many(productImages),
  variants: many(variants),
}));

export const productImagesRelations = relations(productImages, ({ one }) => ({
  product: one(products, { fields: [productImages.productId], references: [products.id] }),
}));

export const variantsRelations = relations(variants, ({ one }) => ({
  product: one(products, { fields: [variants.productId], references: [products.id] }),
}));

export const ordersRelations = relations(orders, ({ many, one }) => ({
  items: many(orderItems),
  events: many(orderEvents),
  withdrawals: many(withdrawals),
  customer: one(customers, { fields: [orders.customerId], references: [customers.id] }),
}));

export const orderItemsRelations = relations(orderItems, ({ one }) => ({
  order: one(orders, { fields: [orderItems.orderId], references: [orders.id] }),
}));

export const orderEventsRelations = relations(orderEvents, ({ one }) => ({
  order: one(orders, { fields: [orderEvents.orderId], references: [orders.id] }),
}));

export const customersRelations = relations(customers, ({ many }) => ({ orders: many(orders) }));

export const withdrawalsRelations = relations(withdrawals, ({ one, many }) => ({
  order: one(orders, { fields: [withdrawals.orderId], references: [orders.id] }),
  mails: many(withdrawalMails),
}));

export const withdrawalMailsRelations = relations(withdrawalMails, ({ one }) => ({
  withdrawal: one(withdrawals, { fields: [withdrawalMails.withdrawalId], references: [withdrawals.id] }),
}));

// ─── Row types ───────────────────────────────────────────────────────────────
export type Brand = typeof brands.$inferSelect;
export type Category = typeof categories.$inferSelect;
export type Product = typeof products.$inferSelect;
export type ProductImage = typeof productImages.$inferSelect;
export type Variant = typeof variants.$inferSelect;
export type PriceChange = typeof priceChanges.$inferSelect;
export type Order =typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type OrderEvent = typeof orderEvents.$inferSelect;
export type Coupon = typeof coupons.$inferSelect;
export type Sale = typeof sales.$inferSelect;
export type PaymentAttempt = typeof paymentAttempts.$inferSelect;
export type UnmatchedPayment = typeof unmatchedPayments.$inferSelect;
export type Withdrawal = typeof withdrawals.$inferSelect;
export type WithdrawalMail = typeof withdrawalMails.$inferSelect;
export type Customer = typeof customers.$inferSelect;
export type AdminUser = typeof adminUsers.$inferSelect;
export type ContactMessage = typeof contactMessages.$inferSelect;
