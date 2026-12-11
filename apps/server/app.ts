import { Hono } from 'hono';
import {
   beginAcceptance, observeAcceptance, observeAcceptanceStage, observeFacilitatorClient,
   observeReadinessFailure, startAcceptanceTiming, type AcceptanceReason,
} from './acceptance-funnel.js';
import { cors } from 'hono/cors';
import { observePublicReadinessOutcome, type PublicReadinessObserver } from './roundwatch-observatory-readiness.js';

import { paymentMiddlewareFromHTTPServer, x402ResourceServer } from '@x402/hono';
import { x402HTTPResourceServer } from '@x402/core/server';
import type {
   FacilitatorClient,
   HTTPTransportContext,
} from '@x402/core/server';
import type { ResourceServerExtension } from '@x402/core/types';
import { decodePaymentSignatureHeader } from '@x402/core/http';
import { ExactAvmScheme } from '@x402/avm/exact/server';
import {
   USDC_DECIMALS,
   convertToTokenAmount,
   decodeSignedTransaction,
   getSenderFromTransaction,
   getTransactionId,
   isValidAlgorandAddress,
} from '@x402/avm';
import {
   bazaarResourceServerExtension,
   declareDiscoveryExtension,
} from '@x402/extensions/bazaar';

import {
   DEFAULT_SIGNED_PAYMENT_BURST,
   DEFAULT_SIGNED_PAYMENT_CONCURRENCY,
   DEFAULT_SIGNED_PAYMENT_REQUESTS_PER_SECOND,
   SignedPaymentGate,
   type SignedPaymentGateOptions,
} from './free-payment-gate.js';
import type { RoundWatchIndexer } from './roundwatch-indexer.js';
import type { PaidAdmissionReadinessCheck } from './roundwatch-paid-readiness.js';
import {
   captureWatchEconomicsTurn,
   finishWatchEconomicsTurn,
   type FreeRequestCategory,
   type RoundWatchEconomicsMetrics,
} from './roundwatch-metrics.js';
import {
   TESTNET_NETWORK_CONFIG,
   type RoundWatchNetworkConfig,
} from './network-config.js';
import type {
   RoundWatchStore,
   SettlementIntent,
   WatchRecord,
   WatchSpec,
} from './roundwatch-store.js';
import {
   IdempotencyConflictError,
   LegacyIdempotencyReservationError,
   WatchCapacityError,
} from './roundwatch-store.js';
import { merchantIdentityHtml } from './merchant-identity.js';
import { buildLlmsTxt, buildOpenApiDocument } from './api-docs.js';
import {
   buildWatchEligibilityContract,
   eligibilityBoundarySummary,
   NEW_WATCH_IDEMPOTENCY_PLACEHOLDER,
   NEW_WATCH_INVOICE_NOTE_PLACEHOLDER,
   newWatchCallerIntentAdmissionError,
   resolveRoundWatchOperatingMode,
   type RoundWatchOperatingMode,
} from './roundwatch-contract.js';
import { handleMcpHttpRequest } from './mcp.js';
import {
   MAX_WATCH_REQUEST_BODY_BYTES,
   RequestBodyReadTimeoutError,
   RequestBodyTooLargeError,
   readJsonBodyWithLimit,
} from './request-body.js';
import {
   createRequestTelemetryMiddleware,
   type RequestTelemetryOptions,
} from './request-telemetry.js';

export const ALGORAND_TESTNET = TESTNET_NETWORK_CONFIG.network;
export const TESTNET_USDC_ASSET_ID = TESTNET_NETWORK_CONFIG.usdcAssetIdNumber;
export const ROUNDWATCH_SERVICE_PRICE_USD = '0.10';
export const ROUNDWATCH_SERVICE_ATOMIC_AMOUNT = convertToTokenAmount(
   ROUNDWATCH_SERVICE_PRICE_USD,
   USDC_DECIMALS,
);

const ROUNDWATCH_ID_HEADER = 'x-roundwatch-id';
const MAX_SAFE_ATOMIC_AMOUNT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_SAFE_ATOMIC_AMOUNT_DIGITS = MAX_SAFE_ATOMIC_AMOUNT.toString().length;
const MAX_PAYMENT_SIGNATURE_HEADER_BYTES = 16 * 1024;
const DEFAULT_SIGNED_WATCH_BODY_READ_TIMEOUT_MILLISECONDS = 5_000;
const ROUNDWATCH_SERVICE_NAME = 'RoundWatch';
const EXAMPLE_MONITORED_SENDER = 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBAKQ4C4';
const ROUNDWATCH_ICON_URL = 'https://roundwatch.observer/favicon.svg';
const ROUNDWATCH_DISCOVERY_TAGS = [
   'algorand',
   'usdc',
   'payment-monitoring',
   'ai-agents',
   'x402',
] as const;

export interface ReadinessSnapshot {
   ready: boolean;
   checks: Record<string, boolean>;
}

interface PaidResourceMatch {
   canonicalPath: string;
   canonical: boolean;
}

function classifyPaidResourceRequest(
   method: string,
   rawUrl: string,
   frameworkPath: string,
   watchPath: string,
): PaidResourceMatch | undefined {
   const canonicalPath =
      method.toUpperCase() === 'GET'
         ? '/demo'
         : method.toUpperCase() === 'POST'
           ? watchPath
           : undefined;

   if (!canonicalPath) return undefined;

   const rawPath = new URL(rawUrl).pathname;
   const canonicalFolded = canonicalPath.toLowerCase();
   const x402Equivalent =
      normalizeX402RawPath(rawPath).toLowerCase() === canonicalFolded ||
      normalizeX402DecodedPath(frameworkPath).toLowerCase() ===
         canonicalFolded;

   if (!x402Equivalent) return undefined;

   return {
      canonicalPath,
      canonical: frameworkPath === canonicalPath,
   };
}

function normalizeX402RawPath(path: string): string {
   const normalized = path
      .split(/[?#]/)[0]!
      .split('/')
      .map(segment => {
         let decoded: string;
         try {
            decoded = decodeURIComponent(segment);
         } catch {
            return segment;
         }

         return decoded.replace(/\//g, '%2F').replace(/\\/g, '%5C');
      })
      .join('/');

   return normalizeX402DecodedPath(normalized);
}

function normalizeX402DecodedPath(path: string): string {
   const pathWithoutQuery = path.split(/[?#]/)[0]!;
   return (
      pathWithoutQuery
         .replace(/\/+/g, '/')
         .replace(/(.+?)\/+$/, '$1') || '/'
   );
}

interface BazaarExtensionOutcome {
   status?: string;
   rejectedReason?: string;
}

function readBazaarExtensionOutcome(
   result: unknown,
): BazaarExtensionOutcome | undefined {
   if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return undefined;
   }

   const extensionResponses =
      (result as { extensionResponses?: unknown }).extensionResponses;
   if (
      !extensionResponses ||
      typeof extensionResponses !== 'object' ||
      Array.isArray(extensionResponses)
   ) {
      return undefined;
   }

   const bazaar =
      (extensionResponses as Record<string, unknown>).bazaar;
   if (!bazaar || typeof bazaar !== 'object' || Array.isArray(bazaar)) {
      return undefined;
   }

   const record = bazaar as Record<string, unknown>;
   return {
      ...(typeof record.status === 'string'
         ? { status: record.status }
         : {}),
      ...(typeof record.rejectedReason === 'string'
         ? { rejectedReason: record.rejectedReason }
         : {}),
   };
}

function logBazaarExtensionOutcome(result: unknown): void {
   const outcome = readBazaarExtensionOutcome(result);

   if (!outcome) {
      console.info(
         'RoundWatch Bazaar extension outcome unavailable from facilitator sidechannel',
      );
      return;
   }

   console.info(
      `RoundWatch Bazaar extension outcome status=${outcome.status ?? 'unknown'}${outcome.rejectedReason ? ` rejectedReason=${outcome.rejectedReason}` : ''}`,
   );
}

export interface AppDependencies {
   avmAddress: string;
   facilitatorClient: FacilitatorClient;
   store: RoundWatchStore;
   indexer: RoundWatchIndexer;
   networkConfig?: RoundWatchNetworkConfig;
   operatingMode?: RoundWatchOperatingMode;
   publicBaseUrl?: string;
   syncFacilitatorOnStart?: boolean;
   requireSettlementIntent?: boolean;
   economicsMetrics?: RoundWatchEconomicsMetrics;
   signedPaymentGateOptions?: SignedPaymentGateOptions;
   signedWatchBodyGateOptions?: SignedPaymentGateOptions;
   signedWatchBodyReadTimeoutMilliseconds?: number;
   mcpRequestGateOptions?: SignedPaymentGateOptions;
   recoveryRequestGateOptions?: SignedPaymentGateOptions;
   readinessCheck?: () => ReadinessSnapshot;
   publicReadinessObserver?: PublicReadinessObserver;
   paidAdmissionReadinessCheck?: PaidAdmissionReadinessCheck;
   requestTelemetry?: RequestTelemetryOptions;
}

const demoDiscovery = declareDiscoveryExtension({
   output: {
      example: {
         ok: true,
         message: 'x402 payment verified',
         timestamp: '2026-09-11T12:00:00.000Z',
      },
   },
});

function createWatchDiscovery(
   workUnitBudget: number,
   watchTtlMilliseconds: number,
) {
   const eligibility = buildWatchEligibilityContract(
      watchTtlMilliseconds,
   );

   return declareDiscoveryExtension({
      bodyType: 'json',
      input: {
         idempotencyKey: NEW_WATCH_IDEMPOTENCY_PLACEHOLDER,
         expectedSender: EXAMPLE_MONITORED_SENDER,
         expectedReceiver: 'AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI',
         atomicAmount: '1000000',
         invoiceNote: NEW_WATCH_INVOICE_NOTE_PLACEHOLDER,
      },
      inputSchema: {
         properties: {
            idempotencyKey: {
               type: 'string',
               minLength: 8,
               maxLength: 128,
               description:
                  'Caller-generated stable key used to prevent duplicate durable watches for the same payment intent. Do not submit the discovery example literal; a UUID is recommended.',
            },
            expectedSender: {
               type: 'string',
               minLength: 58,
               maxLength: 58,
               description:
                  'Nonzero Algorand address expected to send the future USDC payment',
            },
            expectedReceiver: {
               type: 'string',
               minLength: 58,
               maxLength: 58,
               description:
                  'Algorand address expected to receive the future USDC payment',
            },
            atomicAmount: {
               type: 'string',
               pattern: '^[1-9]\\d*$',
               description:
                  'Exact USDC amount in atomic units; Algorand USDC uses 6 decimals, so 1000000 means 1 USDC',
            },
            invoiceNote: {
               type: 'string',
               minLength: 1,
               maxLength: 128,
               description:
                  'Optional exact UTF-8 Algorand transaction note used to disambiguate the expected payment',
            },
         },
         required: [
            'idempotencyKey',
            'expectedSender',
            'expectedReceiver',
            'atomicAmount',
         ],
      },
      output: {
         example: {
            watchId: 'WATCH_ID_RETURNED_AFTER_SUCCESSFUL_PAID_CREATION',
            workUnitBudget,
            eligibilityTtlMs: watchTtlMilliseconds,
            eligibility,
            expiresAt: 'ISO_8601_DEADLINE_RETURNED_FOR_THIS_WATCH',
            message:
               'Example only. A real watch is returned only if x402 settlement and durable activation succeed',
         },
         schema: {
            type: 'object',
            properties: {
               watchId: {
                  type: 'string',
                  description:
                     'Durable identifier used to retrieve the watch status and eventual on-chain evidence',
               },
               workUnitBudget: {
                  type: 'integer',
                  minimum: 1,
                  description:
                     'Maximum durable background work units allocated to this watch',
               },
               eligibilityTtlMs: {
                  type: 'integer',
                  minimum: 1,
                  description:
                     'Eligibility window in milliseconds, measured from durable watch preparation before x402 settlement completes',
               },
               eligibility: {
                  type: 'object',
                  description:
                     'Strict pre-purchase eligibility boundaries. The payment must confirm after activationRound and strictly before expiresAt.',
               },
               expiresAt: {
                  type: 'string',
                  description:
                     'Creation-based eligibility deadline for the watched future payment',
               },
               message: {
                  type: 'string',
                  description:
                     'Human-readable confirmation that durable activation succeeded',
               },
            },
            required: [
               'watchId',
               'workUnitBudget',
               'eligibilityTtlMs',
               'eligibility',
               'expiresAt',
               'message',
            ],
         },
      },
   });
}

export function createApp(dependencies: AppDependencies): Hono {
   return buildAppRuntime(dependencies).app;
}

export interface AppRuntime {
   app: Hono;
   initializePayments(): Promise<void>;
}

/** Production explicitly owns initialization before opening the listener. */
export function createAppRuntime(dependencies: AppDependencies): AppRuntime {
   return buildAppRuntime({ ...dependencies, syncFacilitatorOnStart: false });
}

function buildAppRuntime(dependencies: AppDependencies): AppRuntime {
   const {
      avmAddress,
      facilitatorClient,
      store,
      indexer,
      networkConfig = TESTNET_NETWORK_CONFIG,
      publicBaseUrl,
      syncFacilitatorOnStart = true,
      requireSettlementIntent = networkConfig.name === 'mainnet',
      economicsMetrics,
      signedPaymentGateOptions,
      signedWatchBodyGateOptions,
      signedWatchBodyReadTimeoutMilliseconds =
         DEFAULT_SIGNED_WATCH_BODY_READ_TIMEOUT_MILLISECONDS,
      mcpRequestGateOptions,
      recoveryRequestGateOptions,
      readinessCheck,
      paidAdmissionReadinessCheck,
      requestTelemetry,
   } = dependencies;
   const operatingMode = resolveRoundWatchOperatingMode(dependencies.operatingMode);
   const researchMode = operatingMode === 'research';
   const modeMetadata = researchMode ? { mode: operatingMode } : {};
   const metadataCacheControl = researchMode ? 'no-store' : 'public, max-age=300';
   let publicReadinessObserver: PublicReadinessObserver | undefined;
   try {
      publicReadinessObserver = dependencies.publicReadinessObserver;
   } catch {
      // Optional Observatory wiring must not prevent app construction.
   }

   const signedPaymentGate = new SignedPaymentGate(
      signedPaymentGateOptions ?? {
         requestsPerSecond:
            DEFAULT_SIGNED_PAYMENT_REQUESTS_PER_SECOND,
         burst: DEFAULT_SIGNED_PAYMENT_BURST,
         concurrency: DEFAULT_SIGNED_PAYMENT_CONCURRENCY,
      },
   );
   const signedWatchBodyGate = new SignedPaymentGate(
      signedWatchBodyGateOptions ?? {
         requestsPerSecond:
            DEFAULT_SIGNED_PAYMENT_REQUESTS_PER_SECOND,
         burst: DEFAULT_SIGNED_PAYMENT_BURST,
         concurrency: DEFAULT_SIGNED_PAYMENT_CONCURRENCY,
      },
   );
   if (
      !Number.isFinite(signedWatchBodyReadTimeoutMilliseconds) ||
      signedWatchBodyReadTimeoutMilliseconds <= 0
   ) {
      throw new Error(
         'signedWatchBodyReadTimeoutMilliseconds must be a positive finite number',
      );
   }
   const mcpRequestGate = new SignedPaymentGate(
      mcpRequestGateOptions ?? {
         requestsPerSecond:
            DEFAULT_SIGNED_PAYMENT_REQUESTS_PER_SECOND,
         burst: DEFAULT_SIGNED_PAYMENT_BURST,
         concurrency: DEFAULT_SIGNED_PAYMENT_CONCURRENCY,
      },
   );
   const recoveryRequestGate = new SignedPaymentGate(
      recoveryRequestGateOptions ?? {
         requestsPerSecond:
            DEFAULT_SIGNED_PAYMENT_REQUESTS_PER_SECOND,
         burst: DEFAULT_SIGNED_PAYMENT_BURST,
         concurrency: DEFAULT_SIGNED_PAYMENT_CONCURRENCY,
      },
   );
   const parsedWatchBodies = new WeakMap<Request, unknown>();
   const validatedWatchSpecs = new WeakMap<Request, WatchSpec>();
   const workUnitBudget = store.configuredWorkUnitBudget();
   const watchTtlMilliseconds = store.configuredWatchTtlMilliseconds();
   const eligibilityContract = buildWatchEligibilityContract(
      watchTtlMilliseconds,
   );
   const eligibilitySummary = eligibilityBoundarySummary(
      watchTtlMilliseconds,
   );
   const watchDiscovery = createWatchDiscovery(
      workUnitBudget,
      watchTtlMilliseconds,
   );
   const watchPath = networkConfig.name === 'mainnet' ? '/v1/watch' : '/spike/watch';
   const watchRecoveryPath = `${watchPath}/recover`;
   const watchRouteKey = `POST ${watchPath}`;
   const publicDemoResource = publicBaseUrl ? `${publicBaseUrl}/demo` : undefined;
   const publicWatchResource = publicBaseUrl ? `${publicBaseUrl}${watchPath}` : undefined;
   const machineReadableDocsOptions = {
      networkConfig,
      operatingMode,
      publicBaseUrl,
      serviceReceiver: avmAddress,
      servicePriceUsd: ROUNDWATCH_SERVICE_PRICE_USD,
      serviceAtomicAmount: ROUNDWATCH_SERVICE_ATOMIC_AMOUNT,
      workUnitBudget,
      watchTtlMilliseconds,
      watchPath,
   };
   const openApiDocument = buildOpenApiDocument(machineReadableDocsOptions);
   const llmsTxt = buildLlmsTxt(machineReadableDocsOptions);
   const resourceServer = researchMode
      ? undefined
      : new x402ResourceServer(observeFacilitatorClient(facilitatorClient));

   resourceServer?.register(networkConfig.network, new ExactAvmScheme());
   resourceServer?.registerExtension(
      bazaarResourceServerExtension as unknown as ResourceServerExtension,
   );

   resourceServer?.onAfterSettle(async context => {
      const transport = context.transportContext as
         | HTTPTransportContext
         | undefined;

      if (
         context.phase !== 'after-handler' ||
         transport?.request.path !== watchPath ||
         transport.request.method !== 'POST'
      ) {
         return;
      }

      logBazaarExtensionOutcome(context.result);

      const watchId = getHeader(transport.responseHeaders, ROUNDWATCH_ID_HEADER);

      if (!watchId) {
         observeAcceptance('activation_pending', 'unknown');
         throw new Error('Settled RoundWatch response had no watch ID');
      }

      const settlementEvidence = {
         transaction: context.result.transaction,
         network: context.result.network,
         ...(context.result.payer ? { payer: context.result.payer } : {}),
      };

      let settlementWatch;
      try {
         settlementWatch = store.recordSettlementCandidate(watchId, settlementEvidence);
      } catch (error) {
         observeAcceptance('activation_pending', 'activation_write_failed');
         throw error;
      }

      const metricTurn = captureWatchEconomicsTurn(
         economicsMetrics, watchId,
         settlementWatch.state === 'matched' || settlementWatch.settlementReconciliationTerminal,
      );

      const finishActivationTiming = startAcceptanceTiming('activation');
      let activationFailureReason: AcceptanceReason<'activation_pending'> = 'indexer_unavailable';
      let evidenceMismatch = false;
      try {
         const transfer = await indexer.lookupAssetTransfer(
            settlementEvidence.transaction,
            'activation',
            watchId,
            metricTurn?.recorder,
         );
         activationFailureReason = 'unknown';
         const watch = store.getWatch(watchId);
         if (!transfer || !watch) {
            observeAcceptance('activation_pending', !transfer ? 'lookup_absent' : 'unknown');
            return;
         }
         const matches =
            transfer.transaction === settlementEvidence.transaction &&
            transfer.sender === watch.expectedServicePayer &&
            transfer.receiver === watch.serviceReceiver &&
            transfer.assetId === watch.serviceAssetId &&
            transfer.atomicAmount === watch.serviceAtomicAmount &&
            transfer.round >= (watch.serviceFirstValid ?? Number.MAX_SAFE_INTEGER) &&
            transfer.round <= (watch.serviceLastValid ?? -1);
         if (!matches) {
            evidenceMismatch = true;
            observeAcceptance('activation_rejected', 'evidence_mismatch');
            store.markSettlementInvalid(watchId);
            finishWatchEconomicsTurn(metricTurn, store.getWatch(watchId));
            return;
         }
         activationFailureReason = 'activation_write_failed';
         store.activateWatch(watchId, settlementEvidence, transfer.round);
         observeAcceptance('activation_confirmed', 'activated');
      } catch (error) {
         if (!evidenceMismatch) observeAcceptance('activation_pending', activationFailureReason);
         console.warn(
            'RoundWatch could not confirm the service transaction activation round:',
            safeErrorMessage(error),
         );
         return;
      } finally {
         finishActivationTiming();
      }
   });

   resourceServer?.onSettleFailure(async context => {
      const transport = context.transportContext as
         | HTTPTransportContext
         | undefined;

      if (
         transport?.request.path !== watchPath ||
         transport.request.method !== 'POST'
      ) {
         return;
      }

      const watchId = getHeader(transport.responseHeaders, ROUNDWATCH_ID_HEADER);

      if (watchId) {
         store.markSettlementUnknown(watchId);
      }
   });

   const app = new Hono();

   if (requestTelemetry) {
      app.use(
         '*',
         createRequestTelemetryMiddleware(watchPath, requestTelemetry),
      );
   }

   app.use(
      '*',
      cors({
         origin: '*',
         allowMethods: ['GET', 'POST', 'OPTIONS'],
         allowHeaders: [
            'Content-Type',
            'Payment-Signature',
            'MCP-Protocol-Version',
            'Mcp-Method',
            'Mcp-Name',
            'Mcp-Session-Id',
         ],
         exposeHeaders: [
            'Payment-Required',
            'Payment-Response',
            'X-RoundWatch-Id',
            'MCP-Protocol-Version',
         ],
         maxAge: 86_400,
      }),
   );

   if (economicsMetrics) {
      app.use(async (c, next) => {
         const startedAt = performance.now();
         const requestBytes = declaredContentLength(
            c.req.header('content-length'),
         );

         await next();

         const wallTimeMs = Math.max(0, performance.now() - startedAt);
         const category = classifyFreeRequest(
            c.req.method,
            c.req.path,
            c.res.status,
            watchPath,
            c.req.header('payment-signature') !== undefined,
         );

         if (!category) return;

         const responseBytes = await responseByteLength(c.res);
         try {
            economicsMetrics.recordFreeRequest(category, {
               status: c.res.status,
               ...(requestBytes === undefined ? {} : { requestBytes }),
               responseBytes,
               wallTimeMs,
            });
         } catch (error) {
            console.warn(
               'RoundWatch economics free-request metric failed:',
               error instanceof Error ? error.message : 'Unknown metrics error',
            );
         }
      });
   }

   app.get('/', c => {
      c.header('cache-control', metadataCacheControl);
      return c.html(merchantIdentityHtml(operatingMode));
   });

   app.get('/health', c => {
      c.header('cache-control', 'no-store');
      return c.json({
         status: 'ok',
         purpose: 'liveness',
         network: networkConfig.name,
         ...modeMetadata,
      });
   });

   app.get('/ready', c => {
      c.header('cache-control', 'no-store');

      let response: Response;
      let snapshot: ReadinessSnapshot;
      let completeOutcome = readinessCheck !== undefined;
      try {
         const storageReady = store.readinessCheck();
         snapshot = readinessCheck?.() ?? {
            ready: storageReady,
            checks: {
               storage: storageReady,
            },
         };

         response = c.json(
            {
               status: snapshot.ready ? 'ready' : 'not_ready',
               network: networkConfig.name,
               ...modeMetadata,
               checks: snapshot.checks,
            },
            snapshot.ready ? 200 : 503,
         );
      } catch {
         snapshot = { ready: false, checks: { readinessCheck: false } };
         completeOutcome = true;
         response = c.json(
            {
               status: 'not_ready',
               network: networkConfig.name,
               ...modeMetadata,
               checks: {
                  readinessCheck: false,
               },
            },
            503,
         );
      }
      // The operational catch above owns the original response semantics only.
      // Projection/publication is independently isolated and cannot change it.
      if (completeOutcome) observePublicReadinessOutcome(publicReadinessObserver, snapshot);
      return response;
   });

   app.use('*', async (c, next) => {
      await next();

      if (
         c.req.path === watchPath ||
         c.req.path.startsWith(`${watchPath}/`)
      ) {
         c.header('cache-control', 'no-store');
      }
   });

   app.get('/openapi.json', c => {
      c.header('cache-control', metadataCacheControl);
      return c.json(openApiDocument);
   });

   app.get('/llms.txt', c => {
      c.header('cache-control', metadataCacheControl);
      return c.text(llmsTxt);
   });

   const mcpDependencies = { ...machineReadableDocsOptions, store };
   app.all('/mcp', async c => {
      if (c.req.method !== 'POST') {
         return handleMcpHttpRequest(c.req.raw, mcpDependencies);
      }

      const admission = mcpRequestGate.tryAcquire();
      if (!admission.allowed) {
         c.header('retry-after', '1');
         return c.json(
            {
               error: 'MCP request capacity is temporarily exhausted',
               code: 'mcp_request_rate_limited',
            },
            429,
         );
      }

      try {
         return await handleMcpHttpRequest(c.req.raw, mcpDependencies);
      } finally {
         admission.release();
      }
   });

   app.use(watchRecoveryPath, async (c, next) => {
      if (c.req.method !== 'POST') {
         await next();
         return;
      }

      const admission = recoveryRequestGate.tryAcquire();
      if (!admission.allowed) {
         c.header('retry-after', '1');
         c.header('cache-control', 'no-store');
         return c.json(
            {
               error: 'Recovery request capacity is temporarily exhausted',
               code: 'watch_recovery_rate_limited',
            },
            429,
         );
      }

      try {
         await next();
      } finally {
         admission.release();
      }
   });

   // @x402/core intentionally normalizes static resource routes (case,
   // repeated/trailing slashes and percent-decoded segments). RoundWatch keeps
   // one canonical public URL per paid resource. Reject any equivalent alias
   // before body parsing or x402 middleware so no alias can reach facilitator
   // verification outside the application admission gate.
   app.use('*', async (c, next) => {
      const paidResource = classifyPaidResourceRequest(
         c.req.method,
         c.req.url,
         c.req.path,
         watchPath,
      );

      if (paidResource && !paidResource.canonical) {
         return c.json(
            {
               error: 'Use the canonical paid resource path',
               code: 'non_canonical_paid_resource_path',
               canonicalPath: paidResource.canonicalPath,
            },
            404,
         );
      }

      await next();
   });

   // Unsigned discovery advertises the offer without reserving capacity or
   // guaranteeing admission. Every presented signature (even empty) must pass
   // paid readiness before body parsing and x402 verification. The injected
   // production check is cached/bounded by its storage and worker components.
   app.use(watchPath, async (c, next) => {
      if (c.req.method !== 'POST') {
         await next();
         return;
      }

      if (researchMode) {
         return c.json(
            {
               error: 'New RoundWatch watches are unavailable in research mode',
               code: 'watch_creation_disabled',
            },
            503,
         );
      }

      beginAcceptance();
      if (c.req.header('payment-signature') === undefined) {
         await next();
         return;
      }

      observeAcceptanceStage('readiness');
      const finishReadinessTiming = startAcceptanceTiming('pre_challenge');
      try {
         const storageReady = store.readinessCheck();
         const snapshot = paidAdmissionReadinessCheck
            ? await paidAdmissionReadinessCheck()
            : readinessCheck?.() ?? {
                 ready: storageReady,
                 checks: { storage: storageReady },
              };

         if (!snapshot.ready) {
            observeReadinessFailure('pre_challenge', false, snapshot.checks);
            c.header('cache-control', 'no-store');
            return c.json(
               {
                  error:
                     'RoundWatch is not ready to accept paid watch obligations',
                  code: 'service_not_ready',
                  checks: snapshot.checks,
               },
               503,
            );
         }
      } catch {
         observeReadinessFailure('pre_challenge', true, { readinessCheck: false });
         c.header('cache-control', 'no-store');
         return c.json(
            {
               error:
                  'RoundWatch is not ready to accept paid watch obligations',
               code: 'service_not_ready',
               checks: { readinessCheck: false },
            },
            503,
         );
      } finally {
         finishReadinessTiming();
      }

      await next();
   });

   // Bazaar discovery has a chicken-and-egg requirement for body-dependent
   // POST resources: an unpaid caller must be able to receive PAYMENT-REQUIRED
   // plus the declared example/schema before it knows how to construct the
   // purchase body. Therefore semantic body validation is intentionally
   // deferred until the caller presents PAYMENT-SIGNATURE.
   //
   // Safety invariant: every signed watch-create attempt is parsed and
   // validated before @x402/hono can verify or settle the payment.
   app.use(watchPath, async (c, next) => {
      if (
         c.req.method !== 'POST' ||
         c.req.header('payment-signature') === undefined
      ) {
         await next();
         return;
      }

      // Signed watch bodies are attacker-controlled streams. Admit them before
      // reading so slow/incomplete bodies cannot bypass bounded request
      // concurrency merely by stalling ahead of the payment-verification gate.
      const bodyAdmission = signedWatchBodyGate.tryAcquire();
      if (!bodyAdmission.allowed) {
         observeAcceptance('signed_request_rate_limited', bodyAdmission.reason === 'rate' ? 'body_rate' : 'body_concurrency');
         c.header('retry-after', '1');
         return c.json(
            {
               error:
                  'Signed watch body admission capacity is temporarily exhausted',
               code: 'signed_watch_body_rate_limited',
            },
            429,
         );
      }

      observeAcceptanceStage('body_validation');
      try {
         try {
            const body = await readJsonBodyWithLimit(
               c.req.raw,
               MAX_WATCH_REQUEST_BODY_BYTES,
               signedWatchBodyReadTimeoutMilliseconds,
            );
            parsedWatchBodies.set(c.req.raw, body);
         } catch (error) {
            if (error instanceof RequestBodyTooLargeError) {
               observeAcceptance('body_validation_rejected', 'body_too_large');
               return c.json(
                  {
                     error: 'Watch request body is too large',
                     code: 'watch_request_body_too_large',
                  },
                  413,
               );
            }

            if (error instanceof RequestBodyReadTimeoutError) {
               observeAcceptance('body_validation_rejected', 'body_timeout');
               return c.json(
                  {
                     error: 'Watch request body read timed out',
                     code: 'watch_request_body_timeout',
                  },
                  408,
               );
            }

            observeAcceptance('body_validation_rejected', 'json_invalid');
            return c.json({ error: 'Expected a JSON request body' }, 400);
         }
      } finally {
         bodyAdmission.release();
      }

      await next();
   });

   app.use(watchPath, async (c, next) => {
      if (
         c.req.method !== 'POST' ||
         c.req.header('payment-signature') === undefined
      ) {
         await next();
         return;
      }

      if (!parsedWatchBodies.has(c.req.raw)) {
         observeAcceptance('body_validation_rejected', 'json_invalid');
         return c.json(
            {
               error: 'Expected a JSON request body',
               code: 'invalid_watch_request',
            },
            400,
         );
      }

      const parsed = parseWatchSpec(
         parsedWatchBodies.get(c.req.raw),
         networkConfig.usdcAssetIdNumber,
      );

      if ('error' in parsed) {
         observeAcceptance('body_validation_rejected', parsed.reason);
         return c.json(
            { error: parsed.error, code: 'invalid_watch_request' },
            400,
         );
      }

      const admissionError = validateNewWatchAdmission(parsed.spec);
      if (admissionError) {
         observeAcceptance('body_validation_rejected',
            admissionError.code === 'example_idempotency_key' ? 'example_key' :
            admissionError.code === 'example_invoice_note' ? 'example_note' : 'zero_sender');
         return c.json(admissionError, 400);
      }

      validatedWatchSpecs.set(c.req.raw, parsed.spec);
      await next();
   });

   // This resumes only after @x402/hono has finished settlement.
   app.use(watchPath, async (c, next) => {
      await next();

      if (c.req.method !== 'POST' || c.res.status >= 400) {
         return;
      }

      const watchId = c.res.headers.get(ROUNDWATCH_ID_HEADER);
      const watch = watchId ? store.getWatch(watchId) : undefined;

      if (!watch || (watch.state !== 'active' && watch.state !== 'matched')) {
         const headers = new Headers(c.res.headers);
         headers.set('content-type', 'application/json; charset=UTF-8');
         c.res = new Response(
            JSON.stringify({
               error:
                  'Service payment settled but durable watch activation was not confirmed',
               ...(watchId ? { watchId } : {}),
            }),
            { status: 500, headers },
         );
      } else {
         observeAcceptance('purchase_completed', 'completed');
      }
   });

   app.use('*', async (c, next) => {
      if (researchMode) {
         await next();
         return;
      }

      const paidResource = classifyPaidResourceRequest(
         c.req.method,
         c.req.url,
         c.req.path,
         watchPath,
      );

      if (!paidResource?.canonical) {
         await next();
         return;
      }

      const paymentHeader = c.req.header('payment-signature');
      if (!paymentHeader) {
         await next();
         return;
      }

      if (
         Buffer.byteLength(paymentHeader, 'utf8') >
         MAX_PAYMENT_SIGNATURE_HEADER_BYTES
      ) {
         observeAcceptance('payment_header_rejected', 'header_too_large');
         return c.json(
            {
               error: 'PAYMENT-SIGNATURE header is too large',
               code: 'payment_signature_header_too_large',
            },
            400,
         );
      }

      try {
         decodePaymentSignatureHeader(paymentHeader);
      } catch {
         observeAcceptance('payment_header_rejected', 'header_encoding_invalid');
         return c.json(
            {
               error: 'Invalid PAYMENT-SIGNATURE header',
               code: 'invalid_payment_signature_header',
            },
            400,
         );
      }

      const admission = signedPaymentGate.tryAcquire();
      if (!admission.allowed) {
         observeAcceptance('signed_request_rate_limited', admission.reason === 'rate' ? 'verification_rate' : 'verification_concurrency');
         c.header('retry-after', '1');
         return c.json(
            {
               error: 'Payment verification capacity is temporarily exhausted',
               code: 'payment_verification_rate_limited',
            },
            429,
         );
      }

      try {
         await next();
      } finally {
         admission.release();
      }
   });

   const paymentHttpServer = resourceServer && new x402HTTPResourceServer(
         resourceServer,
         {
            'GET /demo': {
               accepts: [
                  {
                     scheme: 'exact',
                     price: '$0.005',
                     network: networkConfig.network,
                     payTo: avmAddress,
                     extra: {
                        asset: networkConfig.usdcAssetId,
                        tag: 'x402-global-challenge',
                     },
                  },
               ],
               ...(publicDemoResource ? { resource: publicDemoResource } : {}),
               description:
                  'x402 endpoint returning proof of successful Algorand USDC payment',
               mimeType: 'application/json',
               extensions: demoDiscovery,
            },
            [watchRouteKey]: {
               accepts: [
                  {
                     scheme: 'exact',
                     price: `$${ROUNDWATCH_SERVICE_PRICE_USD}`,
                     network: networkConfig.network,
                     payTo: avmAddress,
                     extra: {
                        asset: networkConfig.usdcAssetId,
                        tag: networkConfig.challengeTag,
                     },
                  },
               ],
               ...(publicWatchResource ? { resource: publicWatchResource } : {}),
               description:
                  `Monitor one exact future Algorand USDC payment on ${networkConfig.name} when no transaction ID exists yet. RoundWatch persists scan progress across restarts and returns a watch ID for later verified on-chain evidence. The watch has a ${workUnitBudget}-turn bounded background work budget. ${eligibilitySummary}`,
               mimeType: 'application/json',
               serviceName: ROUNDWATCH_SERVICE_NAME,
               tags: [...ROUNDWATCH_DISCOVERY_TAGS],
               iconUrl: ROUNDWATCH_ICON_URL,
               extensions: watchDiscovery,
            },
         },
   );
   if (paymentHttpServer) {
      const paymentMiddleware = paymentMiddlewareFromHTTPServer(
         paymentHttpServer,
         undefined,
         undefined,
         syncFacilitatorOnStart,
      );
      app.use(async (c, next) => {
         observeAcceptanceStage('payment_protocol');
         const response = await paymentMiddleware(c, next);
         const observedResponse = response instanceof Response ? response : c.res;
         // This is the normal SDK unsigned offer response, observed after its
         // construction. Other 402s and empty presented headers are not challenges.
         if (c.req.header('payment-signature') === undefined && observedResponse.status === 402 &&
             observedResponse.headers.has('payment-required')) {
            observeAcceptance('challenge_issued', 'payment_required');
         }
         return response;
      });
   }

   // Known-good regression baseline when ROUNDWATCH_NETWORK is omitted/testnet.
   app.get('/demo', c => {
      if (researchMode) {
         c.header('cache-control', 'no-store');
         return c.json({
            ok: true,
            mode: operatingMode,
            simulated: true,
            message: 'Simulated x402 response for research. No payment was requested or settled.',
            timestamp: new Date().toISOString(),
         });
      }

      return c.json({
         ok: true,
         message: 'x402 payment verified',
         timestamp: new Date().toISOString(),
      });
   });

   app.post(watchPath, async c => {
      const spec = validatedWatchSpecs.get(c.req.raw);
      if (!spec) {
         observeAcceptance('internal_admission_failed', 'unknown');
         return c.json({ error: 'Watch request was not validated', code: 'invalid_watch_request' }, 400);
      }

      let settlementIntent: SettlementIntent | undefined;
      observeAcceptanceStage('preparation');
      const paymentHeader = c.req.header('payment-signature');

      if (paymentHeader) {
         try {
            settlementIntent = extractSettlementIntent(
               paymentHeader,
               networkConfig.network,
               avmAddress,
               networkConfig.usdcAssetIdNumber,
               ROUNDWATCH_SERVICE_ATOMIC_AMOUNT,
            );
         } catch (error) {
            if (requireSettlementIntent) {
               observeAcceptance('internal_admission_failed', 'settlement_identity');
               console.error(
                  'RoundWatch could not persist deterministic settlement identity:',
                  safeErrorMessage(error),
               );
               return c.json(
                  { error: 'Unable to prepare durable settlement reconciliation' },
                  500,
               );
            }
         }
      }

      if (requireSettlementIntent && !settlementIntent) {
         observeAcceptance('internal_admission_failed', 'settlement_identity');
         return c.json(
            { error: 'Durable settlement identity is required on MainNet' },
            500,
         );
      }

      let prepared;

      // The authorization flow verifies before this handler and settles only
      // after a successful response. Async refresh can itself return across a
      // microtask gap, so consume CURRENT readiness synchronously afterward.
      // No await separates validateCurrent from prepareWatch's durable commit.
      // A 503 skips x402 settlement.
      const finishReadinessTiming = startAcceptanceTiming('pre_prepare');
      try {
         const storageReady = store.readinessCheck();
         let snapshot = paidAdmissionReadinessCheck
            ? await paidAdmissionReadinessCheck()
            : readinessCheck?.() ?? {
                 ready: storageReady,
                 checks: { storage: storageReady },
              };

         if (snapshot.ready && paidAdmissionReadinessCheck) {
            snapshot = paidAdmissionReadinessCheck.validateCurrent(snapshot);
         }

         if (!snapshot.ready) {
            observeReadinessFailure('pre_prepare', false, snapshot.checks);
            return c.json(
               {
                  error:
                     'RoundWatch is not ready to accept paid watch obligations',
                  code: 'service_not_ready',
                  checks: snapshot.checks,
               },
               503,
            );
         }
      } catch {
         observeReadinessFailure('pre_prepare', true, { readinessCheck: false });
         return c.json(
            {
               error:
                  'RoundWatch is not ready to accept paid watch obligations',
               code: 'service_not_ready',
               checks: { readinessCheck: false },
            },
            503,
         );
      } finally {
         finishReadinessTiming();
      }

      observeAcceptanceStage('preparation');
      try {
         prepared = store.prepareWatch(spec, settlementIntent);
      } catch (error) {
         if (error instanceof LegacyIdempotencyReservationError) {
            observeAcceptance('idempotency_conflicted', 'legacy_reservation');
            return c.json(
               {
                  error:
                     'Idempotency key is reserved by legacy state whose payer ownership is unknown',
                  code: 'legacy_idempotency_conflict',
               },
               409,
            );
         }

         if (error instanceof IdempotencyConflictError) {
            observeAcceptance('idempotency_conflicted', 'different_spec');
            return c.json(
               {
                  error:
                     'Idempotency key is already bound to a different watch specification for this payer',
                  code: 'idempotency_conflict',
               },
               409,
            );
         }

         if (error instanceof WatchCapacityError) {
            observeAcceptance('capacity_rejected', error.scope);
            console.warn(`RoundWatch admission rejected scope=${error.scope}`);
            return c.json(
               {
                  error: 'RoundWatch capacity is currently exhausted',
                  code:
                     error.scope === 'payer'
                        ? 'payer_watch_capacity_exhausted'
                        : 'global_watch_capacity_exhausted',
               },
               429,
            );
         }

         observeAcceptance('internal_admission_failed', 'prepare_failed');
         throw error;
      }

      if (!prepared.created) {
         observeAcceptance('idempotency_replayed', 'same_spec');
         return c.json(
            {
               error: 'Idempotency replay: this payer already has a watch for the same key and specification',
               code: 'idempotency_replay',
               watch: publicWatch(prepared.watch),
            },
            409,
         );
      }

      observeAcceptance('durable_prepared', 'prepared');
      c.header(ROUNDWATCH_ID_HEADER, prepared.watch.id);

      return c.json({
         watchId: prepared.watch.id,
         workUnitBudget: prepared.watch.workUnitBudget,
         eligibilityTtlMs: watchTtlMilliseconds,
         eligibility: eligibilityContract,
         expiresAt: prepared.watch.expiresAt,
         message:
            'The watch is returned only if x402 settlement and durable activation succeed',
      });
   });

   app.post(watchRecoveryPath, async c => {
      let body: unknown;

      try {
         body = await readJsonBodyWithLimit(
            c.req.raw,
            MAX_WATCH_REQUEST_BODY_BYTES,
         );
      } catch (error) {
         if (error instanceof RequestBodyTooLargeError) {
            return c.json(
               {
                  error: 'Recovery request body is too large',
                  code: 'watch_recovery_body_too_large',
               },
               413,
            );
         }

         return c.json({ error: 'Expected a JSON request body' }, 400);
      }

      const parsed = parseWatchSpec(body, networkConfig.usdcAssetIdNumber);
      const servicePayer =
         body && typeof body === 'object' && !Array.isArray(body)
            ? (body as Record<string, unknown>).servicePayer
            : undefined;

      if (
         'error' in parsed ||
         typeof servicePayer !== 'string' ||
         !isValidAlgorandAddress(servicePayer)
      ) {
         return c.json({ error: 'Invalid recovery request' }, 400);
      }

      const existing = store.getByPayerAndIdempotencyKey(
         servicePayer,
         parsed.spec.idempotencyKey,
      );
      const exactMatch =
         existing !== undefined &&
         existing.expectedSender === parsed.spec.expectedSender &&
         existing.expectedReceiver === parsed.spec.expectedReceiver &&
         existing.assetId === parsed.spec.assetId &&
         existing.atomicAmount === parsed.spec.atomicAmount &&
         (existing.invoiceNote ?? undefined) ===
            (parsed.spec.invoiceNote ?? undefined) &&
         existing.expectedServicePayer === servicePayer;

      if (!exactMatch) {
         c.header('cache-control', 'no-store');
         return c.json({ error: 'Recoverable watch not found' }, 404);
      }

      const settlementConfirmed =
         typeof existing.serviceTransaction === 'string' &&
         existing.serviceTransaction.length > 0;
      const recoverable =
         settlementConfirmed &&
         (
            existing.state === 'active' ||
            existing.state === 'matched' ||
            existing.state === 'expired' ||
            existing.state === 'indeterminate'
         );

      if (!recoverable) {
         c.header('cache-control', 'no-store');
         return c.json(
            {
               error: 'Existing watch is not currently recoverable',
               state: existing.state,
               recovery: recoveryDisposition(existing),
            },
            409,
         );
      }

      c.header('cache-control', 'no-store');
      return c.json({ watch: publicWatch(existing) });
   });

   app.get(`${watchPath}/:id`, c => {
      const watch = store.getWatch(c.req.param('id'));

      if (!watch) {
         return c.json({ error: 'Watch not found' }, 404);
      }

      return c.json({ watch: publicWatch(watch) });
   });

   let initialization: Promise<void> | undefined;
   return {
      app,
      initializePayments: () => {
         initialization ??= paymentHttpServer?.initialize() ?? Promise.resolve();
         return initialization;
      },
   };
}

function recoveryDisposition(watch: WatchRecord): {
   retryable: boolean;
   terminal: boolean;
   reason:
      | 'settlement_reconciliation_pending'
      | 'settlement_reconciliation_terminal'
      | 'watch_terminal_nonrecoverable';
   nextAction:
      | 'retry_recovery_later'
      | 'retain_checkpoint_and_investigate';
} {
   const reconciliationPending =
      watch.state === 'settlement_pending' ||
      (watch.state === 'settlement_unknown' &&
         !watch.settlementReconciliationTerminal);

   if (reconciliationPending) {
      return {
         retryable: true,
         terminal: false,
         reason: 'settlement_reconciliation_pending',
         nextAction: 'retry_recovery_later',
      };
   }

   if (
      watch.state === 'settlement_unknown' &&
      watch.settlementReconciliationTerminal
   ) {
      return {
         retryable: false,
         terminal: true,
         reason: 'settlement_reconciliation_terminal',
         nextAction: 'retain_checkpoint_and_investigate',
      };
   }

   return {
      retryable: false,
      terminal: true,
      reason: 'watch_terminal_nonrecoverable',
      nextAction: 'retain_checkpoint_and_investigate',
   };
}

function extractSettlementIntent(
   paymentHeader: string,
   expectedNetwork: string,
   expectedReceiver: string,
   expectedAssetId: number,
   expectedAtomicAmount: string,
): SettlementIntent {
   const decoded = decodePaymentSignatureHeader(paymentHeader) as unknown as {
      accepted?: { network?: unknown };
      payload?: unknown;
   };

   if (
      decoded.accepted?.network !== undefined &&
      decoded.accepted.network !== expectedNetwork
   ) {
      throw new Error('Payment payload network does not match the configured network');
   }

   if (!decoded.payload || typeof decoded.payload !== 'object') {
      throw new Error('Payment payload is missing AVM transaction data');
   }

   const payload = decoded.payload as Record<string, unknown>;
   const paymentGroup = payload.paymentGroup;
   const paymentIndex = payload.paymentIndex;

   if (
      !Array.isArray(paymentGroup) ||
      !paymentGroup.every(item => typeof item === 'string') ||
      !Number.isSafeInteger(paymentIndex) ||
      (paymentIndex as number) < 0 ||
      (paymentIndex as number) >= paymentGroup.length
   ) {
      throw new Error('Payment payload has an invalid AVM payment group');
   }

   const encodedTransaction = paymentGroup[paymentIndex as number] as string;
   const transactionBytes = Buffer.from(encodedTransaction, 'base64');

   if (transactionBytes.length === 0) {
      throw new Error('Payment transaction is empty');
   }

   const expectedTransaction = getTransactionId(transactionBytes);
   const signed = decodeSignedTransaction(encodedTransaction);
   const transaction = signed.txn;
   const payer = getSenderFromTransaction(transactionBytes, true);
   const transfer = transaction.assetTransfer;
   const receiver = transfer?.receiver?.toString();
   const assetId = Number(transfer?.assetId);
   const atomicAmount = transfer?.amount?.toString();
   const firstValid = Number(transaction.firstValid);
   const lastValid = Number(transaction.lastValid);

   if (
      receiver !== expectedReceiver ||
      assetId !== expectedAssetId ||
      atomicAmount !== expectedAtomicAmount ||
      !Number.isSafeInteger(firstValid) || firstValid < 0 ||
      !Number.isSafeInteger(lastValid) || lastValid < firstValid
   ) {
      throw new Error('Signed service transaction terms do not match the accepted purchase');
   }

   return {
      expectedTransaction,
      network: expectedNetwork,
      payer,
      receiver,
      assetId,
      atomicAmount,
      firstValid,
      lastValid,
   };
}

function validateNewWatchAdmission(
   spec: WatchSpec,
): { error: string; code: string } | undefined {
   return newWatchCallerIntentAdmissionError({
      idempotencyKey: spec.idempotencyKey,
      expectedSender: spec.expectedSender,
      ...(spec.invoiceNote === undefined
         ? {}
         : { invoiceNote: spec.invoiceNote }),
   });
}

function parseWatchSpec(
   body: unknown,
   usdcAssetId: number,
): { spec: WatchSpec } | { error: string; reason: AcceptanceReason<'body_validation_rejected'> } {
   if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { error: 'Request body must be an object', reason: 'body_not_object' };
   }

   const input = body as Record<string, unknown>;
   const idempotencyKey = input.idempotencyKey;
   const expectedSender = input.expectedSender;
   const expectedReceiver = input.expectedReceiver;
   const atomicAmount = input.atomicAmount;
   const invoiceNote = input.invoiceNote;

   if (
      typeof idempotencyKey !== 'string' ||
      idempotencyKey.length < 8 ||
      idempotencyKey.length > 128
   ) {
      return { error: 'idempotencyKey must be 8-128 characters', reason: 'idempotency_invalid' };
   }

   if (
      typeof expectedSender !== 'string' ||
      !isValidAlgorandAddress(expectedSender)
   ) {
      return { error: 'expectedSender must be a valid Algorand address', reason: 'sender_invalid' };
   }

   if (
      typeof expectedReceiver !== 'string' ||
      !isValidAlgorandAddress(expectedReceiver)
   ) {
      return { error: 'expectedReceiver must be a valid Algorand address', reason: 'receiver_invalid' };
   }

   if (
      typeof atomicAmount !== 'string' ||
      atomicAmount.length > MAX_SAFE_ATOMIC_AMOUNT_DIGITS ||
      !/^[1-9]\d*$/.test(atomicAmount)
   ) {
      return { error: 'atomicAmount must be a positive safe-integer string', reason: 'amount_invalid' };
   }

   if (BigInt(atomicAmount) > MAX_SAFE_ATOMIC_AMOUNT) {
      return { error: `atomicAmount must not exceed ${MAX_SAFE_ATOMIC_AMOUNT}`, reason: 'amount_invalid' };
   }

   if (
      invoiceNote !== undefined &&
      (typeof invoiceNote !== 'string' ||
         invoiceNote.length === 0 ||
         Buffer.byteLength(invoiceNote, 'utf8') > 128)
   ) {
      return { error: 'invoiceNote must be 1-128 UTF-8 bytes when supplied', reason: 'note_invalid' };
   }

   return {
      spec: {
         idempotencyKey,
         expectedSender,
         expectedReceiver,
         assetId: usdcAssetId,
         atomicAmount,
         ...(typeof invoiceNote === 'string' ? { invoiceNote } : {}),
      },
   };
}

function classifyFreeRequest(
   method: string,
   path: string,
   status: number,
   watchPath: string,
   hasPaymentSignature: boolean,
): FreeRequestCategory | undefined {
   if (method === 'GET' && path === '/health') {
      return 'health';
   }

   if (
      method === 'GET' &&
      path.startsWith(`${watchPath}/`)
   ) {
      return 'watch-status';
   }

   if (
      method === 'POST' &&
      path === watchPath &&
      status >= 400 &&
      hasPaymentSignature
   ) {
      return 'watch-create-payment-rejected';
   }

   if (method === 'POST' && path === watchPath && status === 402) {
      return 'watch-create-402';
   }

   if (
      method === 'POST' &&
      path === watchPath &&
      status >= 400
   ) {
      return 'watch-create-rejected';
   }

   return undefined;
}

function declaredContentLength(value: string | undefined): number | undefined {
   if (!value) return undefined;
   const parsed = Number(value);
   return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

async function responseByteLength(response: Response): Promise<number> {
   const declared = declaredContentLength(
      response.headers.get('content-length') ?? undefined,
   );
   if (declared !== undefined) return declared;

   try {
      return (await response.clone().arrayBuffer()).byteLength;
   } catch {
      return 0;
   }
}

function publicWatch(watch: WatchRecord): Record<string, unknown> {
   const result: Record<string, unknown> = { ...watch };
   for (const internal of [
      'idempotencyKey',
      'evidenceVersion',
      'serviceReceiver',
      'serviceAssetId',
      'serviceAtomicAmount',
      'serviceFirstValid',
      'serviceLastValid',
      'reconciliationAttempts',
      'reconciliationNextAttemptAt',
      'pollingFailureCode',
      'pollingFailureStatus',
      'pollingFailureDisposition',
      'pollingFailureCount',
      'pollingLastFailureAt',
      'pollingRetryAt',
      'closingRound',
   ]) {
      delete result[internal];
   }
   return result;
}

function getHeader(
   headers: Record<string, string> | undefined,
   name: string,
): string | undefined {
   const target = name.toLowerCase();

   return Object.entries(headers ?? {}).find(
      ([key]) => key.toLowerCase() === target,
   )?.[1];
}

function safeErrorMessage(error: unknown): string {
   return error instanceof Error ? error.message : 'Unknown activation-round error';
}
