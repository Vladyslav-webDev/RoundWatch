import type { RoundWatchNetworkConfig } from './network-config.js';
import {
   buildWatchEligibilityContract,
   eligibilityBoundarySummary,
   NEW_WATCH_IDEMPOTENCY_PLACEHOLDER,
   NEW_WATCH_INVOICE_NOTE_PLACEHOLDER,
   RESEARCH_MODE_DESCRIPTION,
   type RoundWatchOperatingMode,
} from './roundwatch-contract.js';
import { MCP_MODERN_PROTOCOL_VERSION } from './mcp.js';

interface MachineReadableDocsOptions {
   operatingMode: RoundWatchOperatingMode;
   networkConfig: RoundWatchNetworkConfig;
   publicBaseUrl?: string;
   serviceReceiver: string;
   servicePriceUsd: string;
   serviceAtomicAmount: string;
   workUnitBudget: number;
   watchTtlMilliseconds: number;
   watchPath: string;
}

const PRODUCT_SITE = 'https://roundwatch.observer';
const QUICKSTART_URL = `${PRODUCT_SITE}/start`;
const TECHNICAL_GUIDE_URL =
   `${PRODUCT_SITE}/algorand-payment-monitoring-api`;
const GITHUB_URL = 'https://github.com/Vladyslav-webDev/RoundWatch';

export function buildOpenApiDocument(
   options: MachineReadableDocsOptions,
): Record<string, unknown> {
   const {
      operatingMode,
      networkConfig,
      publicBaseUrl,
      serviceReceiver,
      servicePriceUsd,
      serviceAtomicAmount,
      workUnitBudget,
      watchTtlMilliseconds,
      watchPath,
   } = options;

   const researchMode = operatingMode === 'research';
   const watchStatusPath = `${watchPath}/{id}`;
   const watchRecoveryPath = `${watchPath}/recover`;
   const eligibility = buildWatchEligibilityContract(
      watchTtlMilliseconds,
   );
   const eligibilitySummary = eligibilityBoundarySummary(
      watchTtlMilliseconds,
   );
   const x402Contract = {
      version: 2,
      scheme: 'exact',
      network: networkConfig.network,
      asset: networkConfig.usdcAssetId,
      payTo: serviceReceiver,
      servicePriceUsd,
      servicePriceAtomicAmount: serviceAtomicAmount,
      challengeTag: networkConfig.challengeTag,
      requestHeader: 'PAYMENT-SIGNATURE',
      challengeHeader: 'PAYMENT-REQUIRED',
      settlementHeader: 'PAYMENT-RESPONSE',
      watchEligibility: eligibility,
   };
   const unavailableCreate = researchMode ? {
      tags: ['RoundWatch'],
      operationId: 'watchCreationUnavailable',
      summary: 'New watch creation is unavailable in research mode',
      responses: {
         '503': {
            description:
               'New watches are unavailable. This endpoint issues no payment requirements and performs no verification or settlement in research mode.',
            content: {
               'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                  example: {
                     error: 'New RoundWatch watches are unavailable in research mode',
                     code: 'watch_creation_disabled',
                  },
               },
            },
         },
      },
   } : undefined;

   return {
      openapi: '3.1.0',
      info: {
         title: 'RoundWatch API',
         version: '1.0.0',
         summary: researchMode
            ? 'Exploring durable payment observation'
            : 'Durable Algorand USDC payment monitoring for autonomous workflows',
         description: researchMode
            ? `${RESEARCH_MODE_DESCRIPTION} This API provides a simulated x402 demonstration, watch status, and exact recovery of existing watch records.`
            : 'RoundWatch creates one durable watch for an exact future top-level direct Algorand USDC payment when no transaction ID exists yet. Inner transactions, clawback transfers, and asset close-out transfers are outside the current matching contract. The create operation is paid through x402; status retrieval is free.',
         license: {
            name: 'MIT',
            identifier: 'MIT',
         },
         contact: {
            url: PRODUCT_SITE,
         },
      },
      ...(publicBaseUrl
         ? {
              servers: [
                 {
                    url: publicBaseUrl,
                    description: `RoundWatch ${networkConfig.name} API`,
                 },
              ],
           }
         : {}),
      externalDocs: researchMode ? {
         description: 'RoundWatch research quickstart and historical evidence',
         url: `${GITHUB_URL}#research-quickstart`,
      } : {
         description: 'RoundWatch quickstart',
         url: QUICKSTART_URL,
      },
      tags: [
         {
            name: 'RoundWatch',
            description: researchMode
               ? 'Status and exact recovery for existing Algorand USDC watches.'
               : 'Create and retrieve durable watches for exact future Algorand USDC payments.',
         },
         {
            name: 'Service',
            description: 'Free service metadata and health endpoints.',
         },
      ],
      paths: {
         '/health': {
            get: {
               tags: ['Service'],
               operationId: 'getHealth',
               summary: 'Check RoundWatch process liveness',
               description: researchMode
                  ? 'Liveness only. Use /ready to check durable storage and background workers.'
                  : 'Liveness only. A 200 response does not claim that durable storage and background workers are ready to accept paid obligations.',
               responses: {
                  '200': {
                     description: 'The HTTP process is alive.',
                     content: {
                        'application/json': {
                           schema: {
                              $ref: '#/components/schemas/HealthResponse',
                           },
                        },
                     },
                  },
               },
            },
         },
         '/ready': {
            get: {
               tags: ['Service'],
               operationId: 'getReadiness',
               summary: 'Check durable-service readiness',
               description: researchMode
                  ? 'Readiness checks durable storage and the background workers that observe and reconcile existing watches.'
                  : 'Public readiness checks cached durable-write capability plus production worker progress/error freshness with transient-probe hysteresis. Paid watch admission separately refreshes stale Indexer capability evidence before issuing a 402 or accepting a signed retry, and fails closed before x402 verification when required capabilities are unavailable.',
               responses: {
                  '200': {
                     description: researchMode
                        ? 'RoundWatch has working durable storage and background workers for existing watches.'
                        : 'RoundWatch is ready to accept paid obligations.',
                     content: {
                        'application/json': {
                           schema: {
                              $ref: '#/components/schemas/ReadinessResponse',
                           },
                        },
                     },
                  },
                  '503': {
                     description: 'The process is alive but the durable service is not ready.',
                     content: {
                        'application/json': {
                           schema: {
                              $ref: '#/components/schemas/ReadinessResponse',
                           },
                        },
                     },
                  },
               },
            },
         },
         ...(researchMode ? {
            '/demo': {
               get: {
                  tags: ['Service'],
                  operationId: 'getResearchDemo',
                  summary: 'Read a simulated x402 verification response',
                  responses: {
                     '200': {
                        description: 'Simulated response. No payment is requested or settled.',
                        content: {
                           'application/json': {
                              schema: { $ref: '#/components/schemas/ResearchDemoResponse' },
                           },
                        },
                     },
                  },
               },
            },
         } : {}),
         [watchPath]: {
            post: unavailableCreate ?? {
               tags: ['RoundWatch'],
               operationId: 'createWatch',
               summary: 'Create a durable watch for one exact future USDC payment',
               description:
                  `Submit the expected sender, receiver, atomic amount, and optional exact note for one top-level direct USDC asset transfer. Inner transactions, clawback transfers, and asset close-out transfers do not count as matches. The service contract includes a ${workUnitBudget}-turn work budget. ${eligibilitySummary} For unpaid discovery, RoundWatch returns HTTP 402 with PAYMENT-REQUIRED and Bazaar request metadata before semantic body validation so body-dependent clients can learn the required request shape. On the paid retry, signed-body reads are admitted through a bounded gate and deadline before parsing. Invalid watch specifications return HTTP 400, oversized bodies return HTTP 413, and body-read timeouts return HTTP 408, all before facilitator verification or settlement. After a valid PAYMENT-SIGNATURE is settled and durable activation is confirmed, the same request returns a watch ID. The watched asset is selected by the server and is not supplied by the caller.`,
               'x-x402': x402Contract,
               requestBody: {
                  required: true,
                  content: {
                     'application/json': {
                        schema: {
                           $ref: '#/components/schemas/CreateWatchRequest',
                        },
                        example: {
                           idempotencyKey: NEW_WATCH_IDEMPOTENCY_PLACEHOLDER,
                           expectedSender:
                              'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBAKQ4C4',
                           expectedReceiver:
                              'AEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEA5RCDXMI',
                           atomicAmount: '1000000',
                           invoiceNote: NEW_WATCH_INVOICE_NOTE_PLACEHOLDER,
                        },
                     },
                  },
               },
               responses: {
                  '200': {
                     description:
                        'x402 settlement succeeded and the durable watch was activated.',
                     headers: {
                        'PAYMENT-RESPONSE': {
                           description:
                              'x402 settlement response exposed to browser clients.',
                           schema: { type: 'string' },
                        },
                        'X-RoundWatch-Id': {
                           description: 'Durable RoundWatch watch ID.',
                           schema: { type: 'string', format: 'uuid' },
                        },
                     },
                     content: {
                        'application/json': {
                           schema: {
                              $ref: '#/components/schemas/CreateWatchResponse',
                           },
                        },
                     },
                  },
                  '400': {
                     description:
                        'Invalid signed watch specification rejected before facilitator verification/settlement, or invalid PAYMENT-SIGNATURE header.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '408': {
                     description:
                        'The signed watch request body did not complete within the bounded read deadline. No facilitator verification or settlement occurred.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '413': {
                     description:
                        'The signed watch request body exceeds the maximum accepted size and is rejected before facilitator verification or settlement.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '402': {
                     description:
                        'Payment required and discovery metadata available. This unpaid response may be returned before semantic validation of the submitted body; use the declared OpenAPI/Bazaar request shape, then retry with PAYMENT-SIGNATURE. Signed retries are validated before facilitator verification or settlement.',
                     headers: {
                        'PAYMENT-REQUIRED': {
                           required: true,
                           description:
                              'Base64-encoded canonical x402 v2 payment challenge.',
                           schema: { type: 'string' },
                        },
                     },
                  },
                  '409': {
                     description:
                        'Idempotency replay for the same payer/key/specification, or an idempotency conflict when the same payer/key is rebound to a different watch specification. No second settlement occurs for the replay/conflict response.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '503': {
                     description:
                        'RoundWatch is alive but durable storage or background workers are not ready to accept a paid obligation. Retry after /ready returns 200.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '429': {
                     description:
                        'Signed-body read, RoundWatch obligation, or payment-verification admission capacity is temporarily exhausted.',
                     headers: {
                        'Retry-After': {
                           description:
                              'Retry delay in seconds when signed-body or payment-verification admission is rate-limited.',
                           schema: { type: 'string' },
                        },
                     },
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '500': {
                     description:
                        'Settlement or durable activation could not be confirmed safely.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
               },
            },
         },
         [watchRecoveryPath]: {
            post: {
               tags: ['RoundWatch'],
               operationId: 'recoverWatch',
               summary: 'Recover an existing watch after losing the paid create response',
               description:
                  'Free exact recovery lookup. Use this after a paid create may have succeeded but the caller lost the returned watchId. Submit the exact original watch specification plus the public Algorand service-payer address that signed the x402 service payment. This endpoint never verifies or settles a payment. It returns an exact watch once service settlement was confirmed, including durable terminal states such as expired or post-activation indeterminate. Unsettled or settlement-ambiguous obligations remain non-recoverable. Do not repay merely because the original response was lost.',
               requestBody: {
                  required: true,
                  content: {
                     'application/json': {
                        schema: {
                           $ref: '#/components/schemas/RecoverWatchRequest',
                        },
                     },
                  },
               },
               responses: {
                  '200': {
                     description:
                        'The exact previously paid watch was found and is recoverable.',
                     content: {
                        'application/json': {
                           schema: {
                              type: 'object',
                              additionalProperties: false,
                              required: ['watch'],
                              properties: {
                                 watch: {
                                    $ref: '#/components/schemas/Watch',
                                 },
                              },
                           },
                        },
                     },
                  },
                  '400': {
                     description: 'Invalid recovery request.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '404': {
                     description:
                        'No exact recoverable watch matches the supplied specification and service payer.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
                  '409': {
                     description:
                        'A matching obligation exists but is not currently recoverable. Inspect state and recovery disposition; retry only when recovery.retryable is true. The response intentionally does not expose the watch ID.',
                     content: {
                        'application/json': {
                           schema: {
                              $ref: '#/components/schemas/RecoveryConflictResponse',
                           },
                        },
                     },
                  },
                  '429': {
                     description:
                        'Free recovery lookup capacity is temporarily exhausted.',
                     headers: {
                        'Retry-After': {
                           description: 'Retry delay in seconds.',
                           schema: { type: 'string' },
                        },
                     },
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
               },
            },
         },
         [watchStatusPath]: {
            get: {
               tags: ['RoundWatch'],
               operationId: 'getWatch',
               summary: 'Retrieve durable watch state and evidence',
               description:
                  'Free status lookup. The caller may exit after successful creation and retrieve the watch later using its durable ID.',
               parameters: [
                  {
                     name: 'id',
                     in: 'path',
                     required: true,
                     description: researchMode
                        ? 'Durable ID from an existing RoundWatch record.'
                        : 'RoundWatch watch ID returned by createWatch.',
                     schema: {
                        type: 'string',
                        format: 'uuid',
                     },
                  },
               ],
               responses: {
                  '200': {
                     description: 'Current durable watch state.',
                     content: {
                        'application/json': {
                           schema: {
                              type: 'object',
                              required: ['watch'],
                              properties: {
                                 watch: {
                                    $ref: '#/components/schemas/Watch',
                                 },
                              },
                           },
                        },
                     },
                  },
                  '404': {
                     description: 'No watch exists with this ID.',
                     content: {
                        'application/json': {
                           schema: { $ref: '#/components/schemas/ErrorResponse' },
                        },
                     },
                  },
               },
            },
         },
      },
      components: {
         schemas: {
            ...(researchMode ? {
               ResearchDemoResponse: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['ok', 'mode', 'simulated', 'message', 'timestamp'],
                  properties: {
                     ok: { type: 'boolean', const: true },
                     mode: { type: 'string', const: 'research' },
                     simulated: { type: 'boolean', const: true },
                     message: { type: 'string' },
                     timestamp: { type: 'string', format: 'date-time' },
                  },
               },
            } : {}),
            HealthResponse: {
               type: 'object',
               additionalProperties: false,
               required: researchMode
                  ? ['status', 'purpose', 'network', 'mode']
                  : ['status', 'purpose', 'network'],
               properties: {
                  status: {
                     type: 'string',
                     const: 'ok',
                  },
                  purpose: {
                     type: 'string',
                     const: 'liveness',
                  },
                  network: {
                     type: 'string',
                     enum: ['mainnet', 'testnet'],
                  },
                  ...(researchMode ? { mode: { type: 'string', const: 'research' } } : {}),
               },
            },
            ReadinessResponse: {
               type: 'object',
               additionalProperties: false,
               required: researchMode
                  ? ['status', 'network', 'mode', 'checks']
                  : ['status', 'network', 'checks'],
               properties: {
                  status: {
                     type: 'string',
                     enum: ['ready', 'not_ready'],
                  },
                  network: {
                     type: 'string',
                     enum: ['mainnet', 'testnet'],
                  },
                  ...(researchMode ? { mode: { type: 'string', const: 'research' } } : {}),
                  checks: {
                     type: 'object',
                     additionalProperties: {
                        type: 'boolean',
                     },
                  },
               },
            },
            CreateWatchRequest: {
               type: 'object',
               additionalProperties: true,
               required: [
                  'idempotencyKey',
                  'expectedSender',
                  'expectedReceiver',
                  'atomicAmount',
               ],
               properties: {
                  idempotencyKey: {
                     type: 'string',
                     minLength: 8,
                     maxLength: 128,
                     description: researchMode
                        ? 'Exact original idempotency key for the existing watch.'
                        : 'Caller-generated stable key scoped to the x402 service payer. Reuse the same key only for the same semantic watch request. Do not submit discovery example literals; UUID-style keys are recommended.',
                  },
                  expectedSender: {
                     type: 'string',
                     minLength: 58,
                     maxLength: 58,
                     description: researchMode
                        ? 'Exact original expected sender, including the checksum-valid zero address if used by a legacy watch.'
                        : 'Checksum-valid nonzero Algorand address expected to send the future USDC payment. The zero address is rejected for new watch creation; exact legacy recovery remains supported.',
                  },
                  expectedReceiver: {
                     type: 'string',
                     minLength: 58,
                     maxLength: 58,
                     description:
                        'Checksum-valid Algorand address expected to receive the future USDC payment.',
                  },
                  atomicAmount: {
                     type: 'string',
                     pattern: '^[1-9]\\d*$',
                     description:
                        'Exact watched USDC amount in atomic units. Algorand USDC uses 6 decimals, so 1000000 means 1 USDC.',
                  },
                  invoiceNote: {
                     type: 'string',
                     minLength: 1,
                     maxLength: 128,
                     description:
                        'Optional exact UTF-8 Algorand transaction note. The runtime enforces a maximum of 128 UTF-8 bytes.',
                  },
               },
            },
            RecoverWatchRequest: {
               allOf: [
                  {
                     $ref: '#/components/schemas/CreateWatchRequest',
                  },
                  {
                     type: 'object',
                     required: ['servicePayer'],
                     properties: {
                        servicePayer: {
                           type: 'string',
                           minLength: 58,
                           maxLength: 58,
                           description:
                              'Checksum-valid public Algorand address that signed the x402 RoundWatch service payment for the original create attempt.',
                        },
                     },
                  },
               ],
            },
            ...(!researchMode ? {
               CreateWatchResponse: {
                  type: 'object',
                  additionalProperties: false,
                  required: [
                     'watchId',
                     'workUnitBudget',
                     'eligibilityTtlMs',
                     'eligibility',
                     'expiresAt',
                     'message',
                  ],
                  properties: {
                     watchId: {
                        type: 'string',
                        format: 'uuid',
                     },
                     workUnitBudget: {
                        type: 'integer',
                        minimum: 1,
                        example: workUnitBudget,
                     },
                     eligibilityTtlMs: {
                        type: 'integer',
                        minimum: 1,
                        example: watchTtlMilliseconds,
                        description:
                           'Creation-based eligibility window in milliseconds, disclosed before purchase.',
                     },
                     eligibility: {
                        type: 'object',
                        additionalProperties: true,
                        example: eligibility,
                        description:
                           'Strict watch eligibility contract. confirmed-round must be > activationRound and round-time must be < expiresAt.',
                     },
                     expiresAt: {
                        type: 'string',
                        format: 'date-time',
                        description:
                           'Exact eligibility deadline persisted when the durable watch is prepared.',
                     },
                     message: {
                        type: 'string',
                     },
                  },
               },
            } : {}),
            Watch: {
               type: 'object',
               additionalProperties: false,
               required: [
                  'id',
                  'state',
                  'expectedSender',
                  'expectedReceiver',
                  'assetId',
                  'atomicAmount',
                  'createdAt',
                  'workUnitsUsed',
               ],
               properties: {
                  id: { type: 'string', format: 'uuid' },
                  state: {
                     type: 'string',
                     enum: [
                        'settlement_pending',
                        'active',
                        'matched',
                        'settlement_unknown',
                        'expired',
                        'indeterminate',
                     ],
                  },
                  expectedSender: {
                     type: 'string',
                     minLength: 58,
                     maxLength: 58,
                  },
                  expectedReceiver: {
                     type: 'string',
                     minLength: 58,
                     maxLength: 58,
                  },
                  assetId: {
                     type: 'integer',
                     example: networkConfig.usdcAssetIdNumber,
                  },
                  atomicAmount: {
                     type: 'string',
                  },
                  invoiceNote: {
                     type: 'string',
                  },
                  expectedServiceTransaction: {
                     type: 'string',
                  },
                  expectedServiceNetwork: {
                     type: 'string',
                  },
                  expectedServicePayer: {
                     type: 'string',
                  },
                  serviceTransaction: {
                     type: 'string',
                  },
                  serviceNetwork: {
                     type: 'string',
                  },
                  servicePayer: {
                     type: 'string',
                  },
                  activationRound: {
                     type: 'integer',
                     minimum: 0,
                  },
                  activatedAt: {
                     type: 'string',
                     format: 'date-time',
                  },
                  scanAfterRound: {
                     type: 'integer',
                     minimum: 0,
                  },
                  createdAt: {
                     type: 'string',
                     format: 'date-time',
                  },
                  expiresAt: {
                     type: 'string',
                     format: 'date-time',
                  },
                  matchedTransaction: {
                     type: 'string',
                  },
                  matchedRound: {
                     type: 'integer',
                     minimum: 0,
                  },
                  workUnitBudget: {
                     type: 'integer',
                     minimum: 1,
                  },
                  workUnitsUsed: {
                     type: 'integer',
                     minimum: 0,
                  },
                  settlementReconciliationTerminal: {
                     type: 'boolean',
                     description:
                        'True when settlement reconciliation has reached a final fail-closed outcome and will not retry.',
                  },
                  terminalReason: {
                     type: 'string',
                     enum: [
                        'work_budget_exhausted',
                        'indexer_permanent_failure',
                     ],
                     description:
                        'Fail-closed terminal reason. indexer_permanent_failure means RoundWatch stopped unchanged polling after a classified non-retryable Indexer rejection; it is not evidence that the watched payment was absent.',
                  },
               },
            },
            RecoveryConflictResponse: {
               type: 'object',
               additionalProperties: false,
               required: ['error', 'state', 'recovery'],
               properties: {
                  error: { type: 'string' },
                  state: {
                     type: 'string',
                     enum: [
                        'settlement_pending',
                        'settlement_unknown',
                        'indeterminate',
                     ],
                  },
                  recovery: {
                     type: 'object',
                     additionalProperties: false,
                     required: [
                        'retryable',
                        'terminal',
                        'reason',
                        'nextAction',
                     ],
                     properties: {
                        retryable: { type: 'boolean' },
                        terminal: { type: 'boolean' },
                        reason: {
                           type: 'string',
                           enum: [
                              'settlement_reconciliation_pending',
                              'settlement_reconciliation_terminal',
                              'watch_terminal_nonrecoverable',
                           ],
                        },
                        nextAction: {
                           type: 'string',
                           enum: [
                              'retry_recovery_later',
                              'retain_checkpoint_and_investigate',
                           ],
                        },
                     },
                  },
               },
            },
            ErrorResponse: {
               type: 'object',
               required: ['error'],
               properties: {
                  error: {
                     type: 'string',
                  },
                  code: {
                     type: 'string',
                  },
                  watchId: {
                     type: 'string',
                     format: 'uuid',
                  },
                  watch: {
                     $ref: '#/components/schemas/Watch',
                  },
               },
            },
         },
      },
   };
}

export function buildLlmsTxt(options: MachineReadableDocsOptions): string {
   const {
      networkConfig,
      publicBaseUrl,
      serviceReceiver,
      servicePriceUsd,
      serviceAtomicAmount,
      workUnitBudget,
      watchTtlMilliseconds,
      watchPath,
   } = options;
   const base = publicBaseUrl ?? '';

   if (options.operatingMode === 'research') {
      return `# RoundWatch

> Exploring durable payment observation on Algorand.

${RESEARCH_MODE_DESCRIPTION}

## Research API

- Network: ${networkConfig.name}
- CAIP-2: ${networkConfig.network}
- Watched asset: Algorand USDC ASA ${networkConfig.usdcAssetId}
- Simulated x402 response: GET ${base}/demo
- Read an existing watch: GET ${base}${watchPath}/{id}
- Recover a lost watch ID: POST ${base}${watchPath}/recover
- Liveness and operating mode: GET ${base}/health
- Durable storage and worker readiness: GET ${base}/ready
- OpenAPI: ${base}/openapi.json
- MCP Streamable HTTP: ${base}/mcp
- Research quickstart and historical evidence: ${GITHUB_URL}#research-quickstart

New watch creation is disabled. POST ${watchPath} returns HTTP 503 with code watch_creation_disabled and no payment challenge. The demonstration is simulated and returns HTTP 200 without requesting or settling a payment.

## Existing watch records

Retrieve an existing watch with its durable ID. If an earlier paid create response was lost, send the exact original watch specification and the public servicePayer address to the free recovery endpoint. Confirmed watches remain recoverable after expiry or post-activation indeterminate completion. Settlement-ambiguous watches retain their original reconciliation state. Matched results include the transaction ID and confirmed round. Exact matching covers top-level direct Algorand USDC transfers with the configured sender, receiver, amount, and an exact note if provided. ${eligibilityBoundarySummary(watchTtlMilliseconds)}

MCP exposes service information, watch status, and exact recovery request preparation. For modern MCP calls, send MCP-Protocol-Version: ${MCP_MODERN_PROTOCOL_VERSION} and the same protocol version in _meta.io.modelcontextprotocol/protocolVersion.
`;
   }

   return `# RoundWatch

> RoundWatch is a durable payment-monitoring API for one exact future Algorand USDC payment when no transaction ID exists yet.

RoundWatch lets a short-lived agent or service define an expected payment, pay once for a durable watch through x402, exit, and later retrieve verified on-chain evidence.

## Use RoundWatch when

- You need to detect one exact future Algorand USDC transfer.
- The future transfer does not have a transaction ID yet.
- The caller should be able to terminate instead of running its own polling worker.
- Restart recovery and persisted scan progress matter.

## Do not use RoundWatch when

- You already know the transaction ID and only need ordinary confirmation.
- You already operate durable Algorand Indexer ingestion or equivalent subscriber infrastructure.
- You require a push webhook callback. RoundWatch is not a webhook delivery service; clients retrieve durable state later.

## Production contract

- Network: ${networkConfig.name}
- CAIP-2: ${networkConfig.network}
- Watched asset: Algorand USDC ASA ${networkConfig.usdcAssetId}
- Create watch: POST ${watchPath}
- Read watch: GET ${watchPath}/{id}\n- Recover lost watch ID after a paid response is lost (free): POST ${watchPath}/recover
- Service price: ${servicePriceUsd} USDC (${serviceAtomicAmount} atomic units)
- Service receiver: ${serviceReceiver}
- Eligibility window: ${watchTtlMilliseconds} ms from durable watch preparation; settlement time consumes part of this window
- Round boundary: transaction confirmed-round must be strictly greater than activationRound; the service-settlement round itself is ineligible
- Time boundary: transaction block round-time must be strictly earlier than expiresAt; a block timestamp exactly equal to expiresAt is ineligible
- Work budget: ${workUnitBudget} durable background turns per watch
- x402 version: 2
- x402 scheme: exact

The x402 payment buys the RoundWatch monitoring service. It is separate from the future USDC payment that RoundWatch watches.

## Machine-readable API

- OpenAPI: ${base}/openapi.json
- LLM instructions: ${base}/llms.txt
- MCP Streamable HTTP: ${base}/mcp
- MCP preferred protocol version: ${MCP_MODERN_PROTOCOL_VERSION}
- Liveness: ${base}/health
- Readiness: ${base}/ready
- API root: ${base || '/'}
- GitHub: ${GITHUB_URL}

The MCP server exposes read-only discovery and status tools plus preparation tools for the paid create request and the free exact recovery request. For modern MCP calls, send MCP-Protocol-Version: ${MCP_MODERN_PROTOCOL_VERSION} and the same protocol version in _meta.io.modelcontextprotocol/protocolVersion. The MCP layer does not hold a wallet and does not sign or settle the x402 payment.

## Human documentation

- Product: ${PRODUCT_SITE}/
- Quickstart: ${QUICKSTART_URL}
- Technical guide: ${TECHNICAL_GUIDE_URL}

## Core behavior

A watch exact-matches sender, receiver, server-selected USDC ASA, atomic amount, and optional exact note for one top-level direct asset transfer. New watch creation requires a nonzero expectedSender; the checksum-valid Algorand zero address is unsupported for monitored senders. Unsigned create requests receive HTTP 402 with PAYMENT-REQUIRED and Bazaar input metadata before semantic body validation. Treat that 402 as service/discovery metadata, not as approval of the submitted body. On a retry carrying PAYMENT-SIGNATURE, RoundWatch admits the signed-body read through bounded rate/concurrency control and a read deadline, then parses and validates the watch specification before facilitator verification or settlement. Invalid watch specifications return HTTP 400; oversized bodies return HTTP 413; body-read timeouts return HTTP 408. These pre-verification failures cannot spend. Inner transactions, clawback transfers, and asset close-out transfers are outside the current matching contract and do not count as payments. ${eligibilityBoundarySummary(watchTtlMilliseconds)} A successful create call returns a durable watch ID only after x402 settlement and durable activation are confirmed. Persist that ID immediately. If the paid create may have succeeded but its response was lost, do not repay: POST the exact original watch specification plus servicePayer to ${watchPath}/recover. Recovery is free and exact-match only. Once RoundWatch confirmed the service settlement, recovery remains available even after the watch becomes expired or post-activation indeterminate; unsettled or settlement-ambiguous obligations remain hidden. Status retrieval is free and marked no-store. Terminal matched evidence includes the matching Algorand transaction ID and confirmed round. A terminal settlement-reconciliation outcome is explicitly surfaced on the watch record. Expiry is proof-based after complete indexed coverage; work-budget exhaustion returns indeterminate rather than claiming absence. Classified permanent Indexer rejection also returns indeterminate with terminalReason=indexer_permanent_failure instead of hot-retrying or claiming absence; transient and unknown polling failures are durably deferred with bounded backoff before another work turn is admitted.
`;
}
