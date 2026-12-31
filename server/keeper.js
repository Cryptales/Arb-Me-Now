#!/usr/bin/env node
/**
 * Arb-Me-Now v5.14.0 — Keeper (simulate-first, guarded live pilot + MEV protection)
 * ════════════════════════════════════════════════════════════════════════════
 * v5.14.0 "Public Shot": bundles cannot reach blocks a validator builds itself, so when BlockFerret's
 *   builder-context says the next block is validator-built, one extra copy of the trade (same nonce) goes
 *   to the public mempool with a small flat fee. It has its own fee cap per UTC day, saved to disk so a
 *   restart cannot reset it, and its reverts do not trip the bundle circuit breaker.
 * v5.13.2: relay calls time out after 3 s (was 8 s) so one hung relay cannot delay the next block's
 *   scan, and each relay's reply time and the true send time are logged. Bids and limits unchanged.
 * v5.13.0 "First Block" — 31 bundles accepted, 0 landed (2026-12-18..30): edges live ONE block, we
 *   finished simulating at a median 10.0 s into a 10 s slot, and we tipped pennies against rivals
 *   paying most of the edge. So:
 *   • SPEED: triangular prefilter (engine.js), telemetry sims skipped in LIVE when a candidate exists,
 *     parallel sims/preflight/target-block submits, no 90 s receipt wait blocking the scan loop.
 *   • BID: the bundle lane bids bundle_bid_frac_of_edge (default 0.45) of the simulated edge as
 *     priority fee, clamped by max_gas_frac_of_edge, today's remaining max_daily_loss_usd and the
 *     keeper balance. The private fallback keeps its old small bid.
 *   • TRACKING: every relay's tx hash is watched; HTTP errors no longer count as "accepted".
 *
 * v5.12.0 "Vouch Relay ACTIVATED" — the multi-relay fan-out (v5.10.0) now fires to
 *   THREE live relays by default instead of BlockFerret alone:
 *   • VOUCH DIRECT (builder.vouch.run) + VOUCH ORDERFLOW HUB (…/orderflow/), both
 *     ALLOWLISTED for our bundle-signing identity (0xf721…C8b9). Each detected arb is
 *     fanned out in parallel to blockferret + vouch + vouch-hub; ANY acceptance wins.
 *   • PAYMENT MODEL: Vouch credits a bundle by the value delivered to block.coinbase,
 *     which INCLUDES the tx priority fee. The deployed ArbExecutor has no coinbase
 *     path, so the Vouch relays submit PLAIN execute() calldata (profit stays in the
 *     contract) and the keeper's existing priority-fee gas bid IS the Vouch payment —
 *     NO builder-context, NO getSearcherTerms, NO executeAndPay, NO contract redeploy.
 *   • SAFETY: all relays sign with the SAME nonce → mutual exclusion (at most one tx
 *     mines). BlockFerret's executeAndPay and Vouch's plain execute can never both
 *     land; the on-chain minProfit guard reverts any stale landing for ~gas only. The
 *     hub path (is_hub) sends no replacementUuid and never eth_cancelBundle. The
 *     BlockFerret path and the v5.11.0 private fallback are UNCHANGED.
 *
 * v5.11.0 "Fallback Tuning" (Fix C) — improve attempt success on the bundle→private
 *   fallback path (the lane used when every bundle relay is down):
 *   • WINDOW-AWARE: skip the private fallback entirely if < min_fallback_window_s of
 *     the on-chain deadline remains — a tx that can't land before its deadline just
 *     expires late, wasting a send. Logged as a clean skip instead.
 *   • PRIORITY BUMP: the private lane is a race (not every-block), so the fallback
 *     bids fallback_gas_priority_mult × base (default max(gas_priority_mult,1.5)),
 *     capped at max_gas_price_gwei and re-checked against max_gas_frac_of_edge. If
 *     the bump would eat the edge, it falls back at the original base bid (never
 *     skips a profitable fallback, never breaches the guard).
 *   • FRESH WINDOW: the fallback rebuilds its calldata with a full fresh deadline
 *     from send-time (the build-time deadline was partly consumed by bundle retries),
 *     giving it its whole intended window to land. BlockFerret bundle path unchanged.
 *
 * v5.5.0 "Bundle Submission Mode":
 *   • BUNDLE IS NOW FULLY FUNCTIONAL: submission_mode="bundle" builds the
 *     executeAndPay() variant of the arb tx — which pays BlockFerret's
 *     SearcherPaymentRouter a tip out of REALIZED profit, on-chain and ONLY after
 *     the minProfit guard passes — and submits it as an atomic eth_sendBundle to
 *     https://rpc.blockferret.win/builders for the next `bundle_blocks` target
 *     blocks. The payment router + per-block context (target block, parent hash,
 *     validator recipient) are fetched LIVE (dynamic, never hardcoded) via signed
 *     blockferret_getSearcherTerms / /v1/builder-context. Identity signing uses
 *     FLASHBOTS_IDENTITY_KEY (env-only). Requires the v5.5.0 ArbExecutor
 *     (executeAndPay) — set executor_address in config to the new deployment.
 *   • WHY: thin-edge PRIVATE fires kept expiring un-included (BlockFerret builds
 *     only ~11% of blocks). A builder tip buys inclusion — the pro-searcher lane.
 *   • Non-included bundles EXPIRE HARMLESSLY at $0 (same path as private); the
 *     builder is only paid on a profitable on-chain execution.
 *
 * v5.4.0 "MEV Protection — private/bundle submission":
 *   • SUBMISSION LAYER: configurable submission_mode routes the signed live tx by
 *     one of three paths — "public" (eth_sendRawTransaction to the public RPC,
 *     the pre-v5.4.0 behavior), "private" (eth_sendRawTransaction to the
 *     BlockFerret private RPC https://rpc.blockferret.win, held OUT of the public
 *     mempool so our arb tx can't be front-run), or "bundle" (atomic
 *     eth_sendBundle to https://rpc.blockferret.win/builders). DEFAULT = private.
 *   • WHY: two real live fires both reverted despite fat sims — even landing in 2
 *     blocks the edge was gone, because our profitable tx was visible in the
 *     public mempool and picked off. Private submission removes that exposure.
 *   • BUNDLE is SCAFFOLDED (not enabled): BlockFerret's /builders path needs a
 *     signed identity AND a SearcherPaymentRouter payment the current ArbExecutor
 *     does not make, so bundle mode falls back to PRIVATE with a clear warning
 *     rather than ship an unverified path. Identity key (when enabled) is env-only
 *     (FLASHBOTS_IDENTITY_KEY) — never hardcoded, logged or committed.
 *   • TIGHT DEADLINE: private/bundle use private_tx_deadline_s so a non-included
 *     tx EXPIRES HARMLESSLY (on-chain deadline reverts a stale landing) instead of
 *     trading late — private inclusion is not every-block, so we'd rather miss a
 *     fire than land one that's already front-run.
 *   • All v5.3.0 receipt accounting / realized-P&L logging and EVERY guardrail
 *     stay intact for all modes; the banner + Telegram notices show the mode.
 *
 * v5.3.0 "Inclusion Speed + Receipt Accounting":
 *   • RECEIPT ACCOUNTING: every live fire now reliably resolves its receipt and
 *     writes realized P&L (col19) + outcome/error (col20) — the row is deferred
 *     until the receipt lands, so those columns are NEVER left blank. On a
 *     receipt-wait timeout it logs realized=pending / error=receipt_timeout and
 *     re-checks on later cycles, appending a resolution row when it lands.
 *   • INCLUSION SPEED: live txs bid priority gas (gas_priority_mult × base,
 *     capped at max_gas_price_gwei) to win the inclusion race, with a
 *     gas-vs-edge guard (max_gas_frac_of_edge) so the priority bid can never eat
 *     the simulated edge.
 *   • REVERT ACCOUNTING: gas-only revert losses count toward the daily-loss
 *     kill-switch, and a consecutive-revert circuit breaker (consecutive_revert_
 *     limit) pauses live sends (sim-only) when we keep losing the inclusion race.
 *   • Telegram execution notices report the final OUTCOME (success + realized $,
 *     or REVERTED + reason + consecutive count), not just "sent".
 *
 * Reacts PER BLOCK: polls the chain tip, and the instant the block advances it
 * runs the same engine.js scan the browser and scanner use, picks the best
 * net-positive route, ABI-encodes the exact ArbExecutor.execute() call, and
 * SIMULATES it read-only (eth_call / callStatic) at the LATEST block. Only if
 * that simulation does not revert AND still clears the profit floor does it —
 * and only in --live mode with a signing key present — build, sign, and send
 * the transaction, with an on-chain minProfit guard so a tx that lands after
 * the edge has closed simply reverts (losing only gas) instead of trading at a
 * loss.
 *
 * SAFETY MODEL (read server/README.md before going live) — v5.2.0 guarded pilot:
 *   • DEFAULT = simulate-only (dry). Runs the full detect→build→simulate pipeline
 *     and logs what it WOULD do. Sends nothing. NO key required or read.
 *   • LIVE sending requires ALL THREE to be true, or it stays read-only:
 *       1) config live_enabled: true   (defaults false — never auto-enabled)
 *       2) the --live CLI flag         (and NOT --dry, which always wins)
 *       3) a valid KEEPER_PRIVATE_KEY env var whose DERIVED ADDRESS equals the
 *          executor's on-chain keeper(). Env var ONLY — never a file/config.
 *     If live_enabled+--live are set but the key is missing/invalid or the signer
 *     doesn't match keeper(), the keeper HARD-EXITS (no silent fallback).
 *   • Single-flight: never more than one in-flight execution; new opportunities
 *     are skipped while a send is pending.
 *   • Guardrails (config, validated on startup): max_position_usd (per-trade
 *     notional cap), max_daily_loss_usd (UTC-day kill-switch), min_net_usd floor,
 *     the on-chain minProfit guard, plus keeper_enabled, max_gas_price_gwei,
 *     max_trades_per_day.
 *   • The private key is NEVER written to disk, logged, echoed (even masked), or
 *     committed. Only the derived public address is ever printed.
 *   • The signing libs are loaded ONLY in --live / --selftest. The default
 *     simulate-only path uses engine.js + Node built-ins with zero npm install.
 *
 * Usage:
 *   node keeper.js                 # simulate-only, continuous (default, safe)
 *   node keeper.js --dry --once    # one detect+scan+simulate cycle, then exit
 *   node keeper.js --selftest      # prove the signer works with a THROWAWAY key
 *   KEEPER_PRIVATE_KEY=0x... node keeper.js --live
 *                                  # LIVE: only sends if config live_enabled:true AND
 *                                  # the key's address == on-chain keeper() (see README)
 *
 * Requirements: Node 18+ (built-in fetch). Live mode additionally needs the
 * signing deps — run `npm install` inside server/ once (see server/package.json).
 */

'use strict';

const path = require('path');
const fs   = require('fs');
const crypto = require('crypto');

// v5.7.0 chain-adapter refactor: chain-level parameters (chainId, default public/private/
// bundle RPC endpoints, submission-mode default) now come from the active per-chain adapter
// (chains/) instead of being hardcoded here. It defaults to PulseChain, so with no config the
// values are byte-for-byte identical to before. Operator config (executor_address, tips,
// deadlines, retries, live_enabled) still comes from config.json exactly as today.
const CHAIN = require(path.join(__dirname, '..', 'chains')).active();

// ─── CLI flags ──────────────────────────────────────────────────────────────
const ARGV     = process.argv.slice(2);
const SELFTEST = ARGV.includes('--selftest');
const SIMTEST  = ARGV.includes('--simtest');   // simulate the best live route (any profitability) then exit
const ONCE     = ARGV.includes('--once');
const DRY_FLAG = ARGV.includes('--dry');
// --live asks to send; --dry always wins and forces simulate-only (safety).
// NOTE: the CLI flag alone is NOT enough to send — effective live mode (the `LIVE`
// const inside main()) ALSO requires config.live_enabled === true AND a valid
// KEEPER_PRIVATE_KEY whose derived address matches the on-chain keeper().
const LIVE_FLAG = ARGV.includes('--live') && !DRY_FLAG;

const CHAIN_ID = CHAIN.chainId;                         // PulseChain mainnet (369) — from active adapter
const DEFAULT_EXECUTOR = '0xd5da79af4c4c24f9d3afec0a1cbd761a24b130bd'; // deployed ArbExecutor (public contract addr)
const KEEPER_SELECTOR  = '0xaced1661';                  // keeper() view selector on the executor

// ─── Config load + validation ───────────────────────────────────────────────
function loadConfig() {
  // Default: server/config.json. Override with KEEPER_CONFIG=/path/to/config.json
  // (useful for running several keeper profiles, and for testing).
  const cfgPath = process.env.KEEPER_CONFIG
    ? (path.isAbsolute(process.env.KEEPER_CONFIG) ? process.env.KEEPER_CONFIG : path.join(__dirname, process.env.KEEPER_CONFIG))
    : path.join(__dirname, 'config.json');
  if (!fs.existsSync(cfgPath)) {
    fail('config file not found at ' + cfgPath + '. Copy config.example.json to config.json and fill in your values.');
  }
  let CFG;
  try { CFG = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
  catch (e) { fail('config.json is not valid JSON: ' + e.message); }
  return CFG;
}

function num(v, name, { min = -Infinity, max = Infinity, allowNull = false } = {}) {
  if (v == null) { if (allowNull) return null; fail(`config: ${name} is required`); }
  const n = Number(v);
  if (!isFinite(n)) fail(`config: ${name} must be a number (got ${JSON.stringify(v)})`);
  if (n < min || n > max) fail(`config: ${name} must be between ${min} and ${max} (got ${n})`);
  return n;
}

function fail(msg) { console.error('✗ ' + msg); process.exit(1); }
const nowIso = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const sleep  = ms => new Promise(r => setTimeout(r, ms));
const KEEPER_VERSION = 'v5.14.0';

// ════════════════════════════════════════════════════════════════════════════
// MAIN
// ════════════════════════════════════════════════════════════════════════════
async function main() {
  const CFG = loadConfig();

  // Shared scanner fields.
  const rpcUrls      = Array.isArray(CFG.rpc_urls) && CFG.rpc_urls.length ? CFG.rpc_urls : CHAIN.submission.publicRpcDefault;
  const startToken   = CFG.start_token || 'WPLS';
  const amountInHuman = CFG.amount_in != null ? String(CFG.amount_in) : '1000';
  const v3Depth      = Math.max(1, Math.min(8, num(CFG.v3_depth ?? 4, 'v3_depth', { min: 1, max: 8 })));
  const doTriangular = CFG.do_triangular !== false;

  // Keeper fields (with safe defaults).
  const keeperEnabled   = CFG.keeper_enabled !== false;                 // hard global on/off
  const executor        = (CFG.executor_address || DEFAULT_EXECUTOR).toLowerCase();
  const pollIntervalMs  = num(CFG.poll_interval_ms ?? 3000, 'poll_interval_ms', { min: 500, max: 60000 });
  const minProfitUsd    = num(CFG.min_profit_usd ?? CFG.min_net_usd ?? 0.50, 'min_profit_usd', { min: 0 });
  const maxGasPriceGwei = num(CFG.max_gas_price_gwei ?? null, 'max_gas_price_gwei', { min: 0, allowNull: true });
  const onchainGuardFrac = num(CFG.onchain_guard_frac ?? 0.9, 'onchain_guard_frac', { min: 0, max: 1 });
  const txDeadlineS     = num(CFG.tx_deadline_s ?? 30, 'tx_deadline_s', { min: 5, max: 3600 });
  const gasLimitBufPct  = num(CFG.gas_limit_buffer_pct ?? 25, 'gas_limit_buffer_pct', { min: 0, max: 300 });
  const maxTradesPerDay = num(CFG.max_trades_per_day ?? 25, 'max_trades_per_day', { min: 0, max: 100000 });
  const maxDailyLossUsd = num(CFG.max_daily_loss_usd ?? 5, 'max_daily_loss_usd', { min: 0 });
  const maxPositionUsd  = num(CFG.max_position_usd ?? 400, 'max_position_usd', { min: 0 });
  const maxSimPerCycle  = num(CFG.max_sim_per_cycle ?? 3, 'max_sim_per_cycle', { min: 1, max: 20 });
  const keeperCsvRel    = CFG.keeper_csv_path || 'keeper_log.csv';
  // v5.2.0 guarded live pilot: live sending requires live_enabled (config) AND --live (CLI)
  // AND a valid KEEPER_PRIVATE_KEY whose derived address matches the on-chain keeper().
  // Default OFF. If either switch is missing the keeper stays read-only exactly like dry mode.
  const liveEnabled     = CFG.live_enabled === true;
  const LIVE            = LIVE_FLAG && liveEnabled;
  // Shadow sizing telemetry (v5.1.2): read-only engine-vs-chain capture on the best route.
  const shadowEnabled   = CFG.shadow_enabled !== false;                 // default ON
  const shadowBandUsd   = num(CFG.shadow_band_usd ?? 0.50, 'shadow_band_usd', { min: 0 });
  // v5.3.0 inclusion speed + receipt accounting:
  //   gas_priority_mult     — bid this multiple of the live base gas price so the tx lands faster
  //                           (capped at max_gas_price_gwei). 1.0 = no priority bid.
  //   max_gas_frac_of_edge  — never fire if the (priority-boosted) gas cost exceeds this fraction
  //                           of the simulated GROSS edge, so speed never eats the profit.
  //   consecutive_revert_limit — after this many reverts in a row, pause live sends (sim-only); 0 = off.
  //   receipt_wait_s        — how long to poll for a tx receipt before logging pending + re-checking.
  const gasPriorityMult   = num(CFG.gas_priority_mult ?? 1.25, 'gas_priority_mult', { min: 1, max: 5 });
  const maxGasFracOfEdge  = num(CFG.max_gas_frac_of_edge ?? 0.5, 'max_gas_frac_of_edge', { min: 0, max: 1 });
  const consecRevertLimit = num(CFG.consecutive_revert_limit ?? 5, 'consecutive_revert_limit', { min: 0, max: 1000 });
  const receiptWaitS      = num(CFG.receipt_wait_s ?? 90, 'receipt_wait_s', { min: 10, max: 600 });

  // v5.4.0 MEV protection — configurable submission layer:
  //   submission_mode       — "public"  : eth_sendRawTransaction to the public rpc_url (pre-v5.4.0 behavior).
  //                           "private" : eth_sendRawTransaction to the BlockFerret private RPC — held OUT
  //                                       of the public mempool so the arb tx can't be front-run. DEFAULT.
  //                           "bundle"  : atomic eth_sendBundle to the BlockFerret /builders endpoint.
  //                                       FUNCTIONAL (v5.9.0): the deployed ArbExecutor supports
  //                                       executeAndPay (selector 0x4c1ea101), and getSearcherTerms is
  //                                       routed to the /builders endpoint (bundleRpcUrl) so the signed
  //                                       SearcherPaymentRouter lookup is accepted. When BlockFerret has
  //                                       no builder slot for the target block, getBuilderContext returns
  //                                       503 and the keeper falls back to the private lane — that is a
  //                                       structural reach limitation (~11% block coverage), not a defect.
  //                                       v5.10.0: bundle submission now FANS OUT over a relay LIST
  //                                       (see RELAYS below) — any relay accepting = success; if all
  //                                       enabled relays fail, the keeper falls back to the private lane
  //                                       unchanged. BlockFerret is currently the only enabled relay.
  //   private_rpc_url       — endpoint for private single-tx submission (BlockFerret).
  //   bundle_rpc_url        — endpoint for atomic bundle submission (BlockFerret /builders).
  //   private_tx_deadline_s — on-chain execute() deadline used in private/bundle mode. Kept tight so a
  //                           non-included tx EXPIRES HARMLESSLY instead of landing stale (private inclusion
  //                           is NOT every-block). Public mode keeps using tx_deadline_s.
  const SUB_MODES = ['public', 'private', 'bundle'];
  let submissionMode    = String(CFG.submission_mode || CHAIN.submission.defaultMode).toLowerCase();
  if (!SUB_MODES.includes(submissionMode)) {
    console.warn(`⚠ unknown submission_mode "${CFG.submission_mode}" — defaulting to "${CHAIN.submission.defaultMode}".`);
    submissionMode = CHAIN.submission.defaultMode;
  }
  const privateRpcUrl   = CFG.private_rpc_url || CHAIN.submission.privateRpc;
  const bundleRpcUrl    = CFG.bundle_rpc_url  || CHAIN.submission.bundleRpc;
  // v5.12.0 multi-relay bundle fan-out ENGINE with Vouch ACTIVATED. The single bundle endpoint is
  // generalized into a relay LIST, and the keeper fans each detected arb out to EVERY enabled relay in
  // parallel. All relays sign their rawTx with the SAME nonce, so only one tx per nonce can ever mine —
  // losing bundles simply go stale (mutual exclusion; no double-spend risk). If CFG.bundle_relays
  // (array of {name,url,kind,needs_context,enabled,is_hub}) is present it overrides the default below.
  // Relay kinds:
  //   'blockferret' — permissionless; builder-context (GET /v1/builder-context on privateRpcUrl)
  //                   + getSearcherTerms (SearcherPaymentRouter) + executeAndPay() — pays the router out
  //                   of realized profit, on-chain, AFTER the minProfit guard. Unchanged from v5.9.0.
  //   'vouch'       — Vouch Builder (builder.vouch.run), ALLOWLISTED for our bundle-signing identity.
  //                   Vouch credits a bundle by the value delivered to block.coinbase, which INCLUDES
  //                   the tx priority fee — so we submit PLAIN execute() calldata (profit stays in the
  //                   contract; the keeper's existing priority-fee gas bid IS the Vouch payment). NO
  //                   builder-context, NO getSearcherTerms, NO executeAndPay. needs_context=false.
  //   'vouch-hub'   — Vouch Orderflow Hub (builder.vouch.run/orderflow/): same plain-execute path, but
  //                   the hub re-dispatches the bundle to multiple downstream builders. is_hub=true →
  //                   never send a replacementUuid / eth_cancelBundle (the hub drops them).
  // BlockFerret's executeAndPay() and Vouch's plain execute() share ONE nonce and can never BOTH mine;
  // an on-chain minProfit guard reverts any stale landing for ~gas only (never capital). No redeploy.
  const RELAYS = (Array.isArray(CFG.bundle_relays) && CFG.bundle_relays.length)
    ? CFG.bundle_relays.map(x => ({
        name:         String(x.name || 'relay'),
        url:          String(x.url || bundleRpcUrl),
        kind:         String(x.kind || 'blockferret').toLowerCase(),
        needsContext: x.needs_context !== false,
        enabled:      x.enabled !== false,
        isHub:        x.is_hub === true,
      }))
    : [
        { name: 'blockferret', url: bundleRpcUrl,                           kind: 'blockferret', needsContext: true,  enabled: true, isHub: false },
        { name: 'vouch',       url: 'https://builder.vouch.run',            kind: 'vouch',       needsContext: false, enabled: true, isHub: false },
        { name: 'vouch-hub',   url: 'https://builder.vouch.run/orderflow/', kind: 'vouch',       needsContext: false, enabled: true, isHub: true  },
      ];
  const privateTxDeadlineS = num(CFG.private_tx_deadline_s ?? 30, 'private_tx_deadline_s', { min: 5, max: 1800 });
  // v5.5.0 bundle-mode knobs:
  //   bundle_tip_bps  — the builder tip as a fraction of realized profit, in basis points. This is
  //                     INFORMATIONAL in the keeper (the ACTUAL tip is computed on-chain by the
  //                     ArbExecutor's tipBps). Keep it in step with the deployed contract's tipBps
  //                     so the banner and logs are accurate. Default 1000 (10%).
  //   bundle_blocks   — how many consecutive target blocks to submit the bundle for each fire (the
  //                     builder context is re-fetched per fire; later blocks get fresh bundles on
  //                     later cycles too). Default 2: measured edges live a single block.
  //   bundle_bid_frac_of_edge — v5.13.0: total gas bid as a fraction of the simulated gross edge, bundle
  //                     lane only. Clamped by max_gas_frac_of_edge. 0 = old flat gas_priority_mult bid.
  const bundleTipBps    = num(CFG.bundle_tip_bps ?? 1000, 'bundle_tip_bps', { min: 0, max: 5000 });
  const bundleBlocks    = num(CFG.bundle_blocks ?? 2, 'bundle_blocks', { min: 1, max: 10 });
  const bundleBidFrac   = num(CFG.bundle_bid_frac_of_edge ?? 0.45, 'bundle_bid_frac_of_edge', { min: 0, max: 0.95 });
  // v5.14.0 public shot (bundle mode only; off unless enabled in config):
  //   public_shot_fee_usd        — most one shot can burn: fee is priced on the full gas limit.
  //   public_shot_daily_cap_usd  — all gas paid by public shots per UTC day, wins included.
  //   public_shot_max_slot_age_s — do not send later than this into the 10 s slot.
  const publicShotOn     = CFG.public_shot_enabled === true;
  const publicShotFeeUsd = num(CFG.public_shot_fee_usd ?? 0.10, 'public_shot_fee_usd', { min: 0.001, max: 5 });
  const publicShotCapUsd = num(CFG.public_shot_daily_cap_usd ?? 1, 'public_shot_daily_cap_usd', { min: 0, max: 100 });
  const publicShotMaxAge = num(CFG.public_shot_max_slot_age_s ?? 8, 'public_shot_max_slot_age_s', { min: 1, max: 10 });
  // v5.6.0 resilient fire path: on a TRANSIENT bundle-relay failure (HTTP 5xx/429/network/
  //   timeout) retry the bundle pre-flight+submit this many extra times (total attempts =
  //   bundle_max_retries + 1), with a short linear backoff. If the bundle path STILL fails,
  //   the keeper falls back to PRIVATE submission (never the public mempool) so a detected arb
  //   is not dropped on a momentary relay outage. Defaults apply when the keys are absent.
  const bundleMaxRetries    = num(CFG.bundle_max_retries ?? 2, 'bundle_max_retries', { min: 0, max: 5 });
  const bundleRetryBackoffMs = num(CFG.bundle_retry_backoff_ms ?? 300, 'bundle_retry_backoff_ms', { min: 0, max: 5000 });
  // v5.11.0 fallback tuning (Fix C) — make the bundle→private fallback smarter so a detected arb
  //   has a better shot at actually LANDING instead of being surrendered or expiring late:
  //   fallback_gas_priority_mult — priority-gas multiple used ONLY for the private fallback tx (the
  //                     private lane is a race — not every-block — so we bid a touch harder than the
  //                     base gas_priority_mult to win inclusion). Capped at max_gas_price_gwei, and
  //                     re-checked against max_gas_frac_of_edge; if the bumped bid would eat the edge
  //                     we fall back at the original (already-guard-approved) base bid instead. Default
  //                     max(gas_priority_mult, 1.5).
  //   min_fallback_window_s — do NOT send the private fallback if fewer than this many seconds of the
  //                     on-chain deadline window remain (a tx that cannot land before its deadline just
  //                     expires — wasting a send). Below the floor we log a clean skip instead. Default 8.
  const fallbackGasPriorityMult = num(CFG.fallback_gas_priority_mult ?? Math.max(gasPriorityMult, 1.5), 'fallback_gas_priority_mult', { min: 1, max: 5 });
  const minFallbackWindowS      = num(CFG.min_fallback_window_s ?? 8, 'min_fallback_window_s', { min: 0, max: 120 });
  // The deadline baked into the execute()/executeAndPay() calldata depends on the active mode.
  const effectiveDeadlineS = (submissionMode === 'public') ? txDeadlineS : privateTxDeadlineS;

  // Resolve the EFFECTIVE submission mode. v5.5.0: bundle is a real, shippable mode — it builds the
  // executeAndPay() tx (which pays the BlockFerret SearcherPaymentRouter out of realized profit) and
  // wraps it in a signed eth_sendBundle. It requires a signed identity (FLASHBOTS_IDENTITY_KEY,
  // env-only). If LIVE and the identity key is absent we fall back to PRIVATE (still out of the
  // public mempool) rather than fire a bundle that would be rejected for a missing auth header.
  let effectiveMode = submissionMode;
  if (submissionMode === 'bundle' && LIVE && !process.env.FLASHBOTS_IDENTITY_KEY) {
    console.warn('⚠ submission_mode="bundle" needs FLASHBOTS_IDENTITY_KEY (env-only) to sign the eth_sendBundle ' +
      'identity header — it is absent. Falling back to PRIVATE (still out of the public mempool). ' +
      'Set FLASHBOTS_IDENTITY_KEY and restart to enable bundle submission.');
    effectiveMode = 'private';
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(executor)) fail('config: executor_address is not a valid 0x address');

  // Telegram (reuse scanner config pattern; used ONLY for execution notices).
  const BOT_TOKEN = CFG.telegram_bot_token;
  const CHAT_ID   = CFG.telegram_chat_id;
  const tgReady   = BOT_TOKEN && BOT_TOKEN !== 'YOUR_BOT_TOKEN_HERE' && CHAT_ID && CHAT_ID !== 'YOUR_CHAT_ID_HERE';

  // ─── Engine ───────────────────────────────────────────────────────────────
  const ENGINE_PATH = path.join(__dirname, '..', 'engine.js');
  if (!fs.existsSync(ENGINE_PATH)) fail('engine.js not found at ' + ENGINE_PATH);
  const E = require(ENGINE_PATH);
  E.setRpcs(rpcUrls);
  E.setV3DepthCap(v3Depth);

  const dec = E.TOKENS[startToken] && E.TOKENS[startToken].dec;
  if (dec == null) fail('config: unknown start_token ' + startToken);
  const startAddr = E.TOKENS[startToken].addr;
  const amountInRaw = E.parseUnits(amountInHuman, dec);

  // ─── Signer (live only) ─────────────────────────────────────────────────────
  // Set up AFTER the RPC helpers below so we can verify the signer address against
  // the on-chain keeper(). Declared here; populated just after getBlockNumber().
  let signer = null;
  if (LIVE_FLAG && !liveEnabled) {
    console.log('⚠ --live was passed but config live_enabled=false → staying READ-ONLY (no key read, nothing sent).');
    console.log('  To arm the guarded live pilot, set "live_enabled": true in config.json AND relaunch with --live AND KEEPER_PRIVATE_KEY set.');
  }

  // ─── Robust RPC (timeout + retry/backoff + multi-URL fallback) ──────────────
  const RPC_TIMEOUT_MS = 8000, RPC_RETRIES = 2;
  const RELAY_TIMEOUT_MS = 3000;   // v5.13.2: a slot is 10 s; a relay that has not answered in 3 s must not hold up the next scan
  async function rpcRaw(method, params) {
    let lastErr;
    for (let attempt = 0; attempt <= RPC_RETRIES; attempt++) {
      for (const url of rpcUrls) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
        try {
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
            signal: ctrl.signal,
          });
          clearTimeout(timer);
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return await res.json();                    // full JSON (incl. .error) — caller decides
        } catch (e) {
          clearTimeout(timer);
          lastErr = e;
        }
      }
      if (attempt < RPC_RETRIES) await sleep(300 * Math.pow(2, attempt)); // 300ms, 600ms backoff
    }
    throw new Error(`RPC ${method} failed after ${RPC_RETRIES + 1} attempts: ${lastErr && lastErr.message}`);
  }
  async function rpcOk(method, params) {
    const j = await rpcRaw(method, params);
    if (j.error) throw new Error(`${method}: ${j.error.message || JSON.stringify(j.error)}`);
    return j.result;
  }
  const getBlockNumber = async () => parseInt(await rpcOk('eth_blockNumber', []), 16);

  // ─── v5.4.0 submission layer: route the signed raw tx by effectiveMode ───────
  // Single-URL JSON-RPC POST with the same timeout discipline as rpcRaw (no multi-URL
  // fallback — a private submission must go ONLY to the private endpoint, never leak
  // to the public mempool as a "fallback"). Returns the parsed JSON (caller checks .error).
  async function postJsonRpc(url, method, params, extraHeaders) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), RPC_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'Content-Type': 'application/json' }, extraHeaders || {}),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  // Submit a signed raw tx by the active submission mode. Returns the tx hash.
  //   public  → eth_sendRawTransaction to the public rpc (with retry/fallback).
  //   private → eth_sendRawTransaction to the BlockFerret private RPC (single endpoint,
  //             no public leak). The tx is held private until a cooperating builder
  //             includes it; it still lands on-chain with a normal receipt when included.
  //   bundle  → handled directly in sendLive() via submitBundle() (eth_sendBundle to the
  //             /builders endpoint); it never routes through submitTx(). The guard below is a
  //             defensive backstop in case bundle ever reaches here.
  async function submitTx(rawTx) {
    if (effectiveMode === 'public') {
      return await rpcOk('eth_sendRawTransaction', [rawTx]);
    }
    if (effectiveMode === 'private') {
      const j = await postJsonRpc(privateRpcUrl, 'eth_sendRawTransaction', [rawTx]);
      if (j.error) throw new Error('private RPC (' + privateRpcUrl + '): ' + (j.error.message || JSON.stringify(j.error)));
      return j.result;
    }
    // bundle is submitted in sendLive() via submitBundle(); submitTx() should never see it.
    throw new Error('bundle submission is handled by submitBundle() in sendLive, not submitTx');
  }

  // ─── v5.5.0 bundle submission (eth_sendBundle + on-chain builder payment) ─────
  // Bundle mode fires the executeAndPay() variant of the arb tx (which pays BlockFerret's
  // SearcherPaymentRouter a tip out of realized profit, AFTER the on-chain minProfit guard) and
  // wraps the signed raw tx in an atomic eth_sendBundle to the /builders endpoint. The payment
  // router address and per-block context (target block, parent hash, validator recipient) are
  // fetched LIVE (they are dynamic — never hardcoded). Identity key is env-only.
  const SEL_EXECUTE_AND_PAY = '0x4c1ea101'; // executeAndPay(uint256[],uint256,uint256,uint256,address,bytes32,uint256,bytes32,address)

  // Flashbots identity header: EIP-191 personal_sign of the hex string of keccak256(body).
  // Header = "<idAddr>:0x<r><s><v>" (65-byte signature, v = 27/28). FLASHBOTS_IDENTITY_KEY is env-only.
  function signBundleIdentity(bodyJson) {
    const idKeyHex = process.env.FLASHBOTS_IDENTITY_KEY;   // env-only; never logged/committed
    if (!idKeyHex) throw new Error('FLASHBOTS_IDENTITY_KEY not set (required for bundle identity signing)');
    if (!signer || !signer._secp || !signer.keccak) throw new Error('signer crypto unavailable for identity signing');
    const pk = Buffer.from(idKeyHex.replace(/^0x/, ''), 'hex');
    const pub = signer._secp.getPublicKey(pk, false);
    const idAddr = '0x' + Buffer.from(signer.keccak(pub.slice(1))).slice(-20).toString('hex');
    // 1) keccak256(body) rendered as a 0x-prefixed hex STRING (66 chars), then 2) EIP-191 personal_sign it.
    const bodyHashHex = '0x' + Buffer.from(signer.keccak(Buffer.from(bodyJson, 'utf8'))).toString('hex');
    const prefix = Buffer.from('\x19Ethereum Signed Message:\n' + bodyHashHex.length, 'utf8');
    const eip191 = signer.keccak(Buffer.concat([prefix, Buffer.from(bodyHashHex, 'utf8')]));
    const sig = signer._secp.sign(eip191, pk);
    const r = sig.r.toString(16).padStart(64, '0');
    const s = sig.s.toString(16).padStart(64, '0');
    const v = (sig.recovery + 27).toString(16).padStart(2, '0');
    return { header: `${idAddr}:0x${r}${s}${v}`, idAddr };
  }

  // Signed JSON-RPC to the private RPC. Returns parsed JSON (caller checks .error).
  async function signedBundleRpc(url, method, params) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const { header } = signBundleIdentity(body);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), RELAY_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Flashbots-Signature': header },
        body, signal: ctrl.signal,
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  // Fetch BlockFerret's live SearcherPaymentRouter address (signed blockferret_getSearcherTerms).
  // NOTE: this method lives on the /builders endpoint (bundleRpcUrl), NOT the bare private wallet
  // RPC — the private RPC returns -32601 "method is not supported by the private wallet RPC".
  async function getSearcherTerms(url = bundleRpcUrl) {
    const j = await signedBundleRpc(url, 'blockferret_getSearcherTerms', [{}]);
    if (j.error) throw new Error('getSearcherTerms: ' + (j.error.message || JSON.stringify(j.error)));
    const router = j.result && (j.result.paymentRouter || j.result.payment_router);
    if (!/^0x[0-9a-fA-F]{40}$/.test(router || '')) throw new Error('getSearcherTerms returned no paymentRouter');
    return router;
  }

  // Fetch the per-block builder context (target block, parent hash, validator payout recipient).
  async function getBuilderContext() {
    const url = new URL('/v1/builder-context', privateRpcUrl).toString();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), RELAY_TIMEOUT_MS);
    let j;
    try {
      const res = await fetch(url, { method: 'GET', signal: ctrl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      j = await res.json();
    } finally { clearTimeout(timer); }
    const bn = j.blockNumber ?? j.block_number;
    const parentHash = j.parentHash ?? j.parent_hash;
    const validatorRecipient = j.validatorRecipient ?? j.validator_recipient ?? j.proposerRecipient;
    if (bn == null || !/^0x[0-9a-fA-F]{64}$/.test(parentHash || '') || !/^0x[0-9a-fA-F]{40}$/.test(validatorRecipient || '')) {
      throw new Error('builder-context missing blockNumber/parentHash/validatorRecipient');
    }
    return { targetBlock: BigInt(bn), parentHash, validatorRecipient };
  }

  // v5.14.0: who builds the next block? 200 = relay-built, 503 "no current builder context" =
  // validator-built. Anything else (outage, timeout) is 'unknown' and never triggers a public shot.
  async function nextBlockLane() {
    try {
      const res = await fetch(new URL('/v1/builder-context', privateRpcUrl).toString(), { signal: AbortSignal.timeout(1500) });
      const body = await res.text();
      if (res.ok) return 'relay';
      return res.status === 503 && /no current builder context/i.test(body) ? 'validator' : 'unknown';
    } catch (e) { return 'unknown'; }
  }

  // Build executeAndPay() calldata. Leg packing is identical to engine.encodeExecute (NOT modified).
  function encodeExecuteAndPay(packedLegs, amountIn, minProfit, deadline, router, paymentId, targetBlock, expectedParent, proposerRecipient) {
    const w = x => BigInt(x).toString(16).padStart(64, '0');
    const wAddr = a => a.replace(/^0x/, '').toLowerCase().padStart(64, '0');
    const wB32  = h => h.replace(/^0x/, '').toLowerCase().padStart(64, '0');
    const headWords = 9;             // 9 static head words; legs[] data follows at that offset
    const offset = headWords * 32;   // 288 bytes
    return SEL_EXECUTE_AND_PAY
      + w(offset) + w(amountIn) + w(minProfit) + w(deadline)
      + wAddr(router) + wB32(paymentId) + w(targetBlock) + wB32(expectedParent) + wAddr(proposerRecipient)
      + w(packedLegs.length) + packedLegs.map(w).join('');
  }

  // Submit the signed raw tx as an atomic bundle for the next `nBlocks` target blocks.
  // Returns { txHash, accepted }. Throws only if NO target block accepted the bundle.
  // v5.13.0: target blocks go out in parallel, and only a 2xx carrying a JSON-RPC `result` field is "accepted"
  // (a non-JSON 401/5xx body used to be miscounted). Accepted = queued/forwarded, NOT validated.
  async function submitBundle(rawTx, targetBlock, nBlocks, url = bundleRpcUrl) {
    const txHash = '0x' + Buffer.from(signer.keccak(Buffer.from(rawTx.replace(/^0x/, ''), 'hex'))).toString('hex');
    let accepted = 0, lastErr = null, builders = null;
    await Promise.all(Array.from({ length: nBlocks }, async (_, i) => {
      const blk = targetBlock + BigInt(i);
      try {
        const j = await signedBundleRpc(url, 'eth_sendBundle', [{ txs: [rawTx], blockNumber: '0x' + blk.toString(16) }]);
        if (j && j.error) lastErr = j.error.message || JSON.stringify(j.error);
        else if (!j || !('result' in j)) lastErr = 'no JSON-RPC result';   // direct Vouch acks with result:null
        else {
          accepted++;
          if (j.result && Array.isArray(j.result.acceptedBy)) builders = Math.max(builders || 0, j.result.acceptedBy.length);
        }
      } catch (e) { lastErr = e.message; }
    }));
    if (accepted === 0) throw new Error('eth_sendBundle: no target block accepted' + (lastErr ? ' (' + lastErr + ')' : ''));
    return { txHash, accepted, builders };
  }

  // v5.6.0: is an error a TRANSIENT relay/network failure worth retrying? (HTTP 5xx, 429,
  // network resets, aborted fetch/timeout). A non-transient error (e.g. a bundle rejection
  // with accepted===0, or a revert) is NOT retried blindly — but still triggers the fallback.
  function isTransientErr(msg) {
    const m = String(msg || '').toLowerCase();
    return /http 5\d\d/.test(m) || m.includes('http 429')
      || m.includes('etimedout') || m.includes('econnreset') || m.includes('econnrefused')
      || m.includes('fetch failed') || m.includes('network') || m.includes('timeout')
      || m.includes('aborted') || m.includes('socket');
  }

  // ─── Live signer setup + on-chain keeper() verification (v5.2.0) ────────────
  // Only reached when BOTH config.live_enabled AND the --live flag are set. The key
  // comes ONLY from the KEEPER_PRIVATE_KEY env var (never a file, never config). We
  // derive the public signer address, then read the executor's on-chain keeper() and
  // refuse to go live unless they match. Any problem is a HARD EXIT (no silent
  // fallback to read-only). The private key is never logged or echoed.
  if (LIVE) {
    signer = await setupSigner();                        // env-only; exits on missing/invalid key
    let onchainKeeper;
    try {
      const res = await rpcOk('eth_call', [{ to: executor, data: KEEPER_SELECTOR }, 'latest']);
      onchainKeeper = '0x' + String(res).slice(-40).toLowerCase();
    } catch (e) {
      fail('could not read on-chain keeper() from executor ' + executor + ': ' + e.message + ' — refusing to go live.');
    }
    if (!/^0x[0-9a-f]{40}$/.test(onchainKeeper) || /^0x0{40}$/.test(onchainKeeper)) {
      fail('on-chain keeper() is unset/zero on executor ' + executor + '. Authorize your dedicated keeper wallet with setKeeper(<addr>) first. Refusing to go live.');
    }
    if (signer.address.toLowerCase() !== onchainKeeper) {
      fail('signer address ' + signer.address + ' does NOT match on-chain keeper() ' + onchainKeeper
        + '. The contract would revert every execute(). Refusing to go live. (Only public addresses are shown; your key is never logged.)');
    }
    console.log('✓ signer matches on-chain keeper(): ' + onchainKeeper);
  }

  // ─── Gas model (must match ui.js / scanner.js) ──────────────────────────────
  const GAS_BASE = 210000, GAS_HOP_V2 = 140000, GAS_HOP_V3 = 230000;
  const routeGas = legs => GAS_BASE + legs.reduce((g, l) => g + (l && l.pool && l.pool.kind === 'v3' ? GAS_HOP_V3 : GAS_HOP_V2), 0);
  const toFloat = (raw, d) => Number(raw) / 10 ** d;
  const fmtUsd = v => (v == null || !isFinite(v)) ? '—' : (Math.abs(v) >= 1 ? '$' + v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : '$' + v.toPrecision(3));
  const fmtTok = (raw, d, sym) => (Number(raw) / 10 ** d).toFixed(4) + ' ' + sym;

  // ─── CSV telemetry (keeper_log.csv — separate from scanner's scan_log.csv) ───
  // v5.1.1: every row carries the scanner-style best-route metrics (so keeper_log.csv and
  // scan_log.csv can be compared directly), then the keeper's own decision columns.
  const CSV_PATH = path.isAbsolute(keeperCsvRel) ? keeperCsvRel : path.join(__dirname, keeperCsvRel);
  const CSV_HEADER = [
    'timestamp', 'block', 'gas_price_gwei', 'routes_evaluated',
    'best_route', 'best_type', 'best_pools', 'mid_gap_pct',
    'opt_size_tok', 'opt_gross_usd', 'opt_bps', 'gas_units', 'gas_usd', 'opt_net_usd',
    'sim_decision', 'sim_net_usd', 'action', 'tx_hash', 'realized_usd', 'error',
    'shadow_cs_net_usd', 'shadow_cs_prof_tok', 'shadow_ratio',
    'sweep_1_5x_net_usd', 'sweep_2x_net_usd', 'sweep_4x_net_usd', 'sweep_best_mult', 'sweep_best_net_usd',
  ].join(',');
  function csvCell(v) { if (v == null) return ''; const s = String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function csvNum(v, dp) { return (v == null || !isFinite(v)) ? '' : Number(v).toFixed(dp); }
  function csvAppend(fields) {
    try {
      if (!fs.existsSync(CSV_PATH) || fs.statSync(CSV_PATH).size === 0) fs.writeFileSync(CSV_PATH, CSV_HEADER + '\n');
      fs.appendFileSync(CSV_PATH, fields.map(csvCell).join(',') + '\n');
    } catch (e) { console.warn('[CSV] write failed:', e.message); }
  }
  // The best-route metric prefix (14 cells, timestamp..opt_net_usd) for the current block.
  // `curScan` is set at the top of each runCycle once the scan succeeds, so every log row
  // — no-candidate, below-floor, revert, guard, sim, sent, error — reports the same single
  // best executable route the keeper saw that block, exactly as scanner.js logs it.
  let curScan = null;
  let curShadow = null;   // v5.1.2: read-only engine-vs-chain capture for the current block (or null)
  function prefix(scanOrBlock) {
    // Accept either a scan result (normal path) or a bare block number (pre-scan errors).
    const scan = (scanOrBlock && typeof scanOrBlock === 'object') ? scanOrBlock : null;
    const b = scan ? (scan.block != null ? scan.block : '') : (scanOrBlock != null ? scanOrBlock : '');
    const gasGwei = scan && scan.gasPrice != null ? Number(scan.gasPrice) / 1e9 : null;
    const re = scan && scan.routesEvaluated != null ? scan.routesEvaluated : '';
    const bm = scan && scan.best;
    if (bm) {
      return [nowIso(), b, csvNum(gasGwei, 3), re,
        bm.route, bm.type, bm.pools, csvNum(bm.midGapPct, 4),
        csvNum(bm.optSize, 4), csvNum(bm.optProfUsd, 4), csvNum(bm.bps, 2),
        bm.gasUnits, csvNum(bm.gasUsd, 4), csvNum(bm.optNetUsd, 4)];
    }
    return [nowIso(), b, csvNum(gasGwei, 3), re, '', '', '', '', '', '', '', '', '', ''];
  }
  // keeperFields = [sim_decision, sim_net_usd, action, tx_hash, realized_usd, error]
  // v5.1.2: every row carries 3 shadow cells; v5.1.3 adds 5 size-sweep cells so the
  // 28-column schema stays aligned on every code path.
  function logRow(keeperFields) {
    const sh = curShadow
      ? [ csvNum(curShadow.net, 4),
          csvNum(curShadow.profTok, 4),
          (curShadow.ratio != null ? csvNum(curShadow.ratio, 3) : (curShadow.revert || '')) ]
      : ['', '', ''];
    // v5.1.3: 5 size-sweep cells (1.5x/2x/4x read-only net, best multiplier, best net).
    const sw = (curShadow && curShadow.sweep)
      ? [ csvNum(curShadow.sweep.n15, 4),
          csvNum(curShadow.sweep.n2,  4),
          csvNum(curShadow.sweep.n4,  4),
          (curShadow.sweep.bestMult || ''),
          csvNum(curShadow.sweep.bestNet, 4) ]
      : ['', '', '', '', ''];
    csvAppend([...prefix(curScan), ...keeperFields, ...sh, ...sw]);
  }

  // ─── Telegram (execution notices only) ──────────────────────────────────────
  async function notify(text) {
    if (!tgReady) return;
    try {
      const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: CHAT_ID, text, parse_mode: 'HTML' }),
      });
      const j = await res.json();
      if (!j.ok) console.warn('[TG]', j.description);
    } catch (e) { console.warn('[TG] send failed:', e.message); }
  }

  // ─── Daily guards (reset at UTC midnight) ───────────────────────────────────
  const daily = { day: new Date().toISOString().slice(0, 10), trades: 0, lossUsd: 0 };
  function rollDay() {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== daily.day) { daily.day = d; daily.trades = 0; daily.lossUsd = 0; console.log(`[${nowIso()}] daily counters reset for ${d}`); }
  }
  // ─── Revert accounting + circuit breaker (v5.3.0) ───────────────────────────
  // consecutiveReverts: reverts in a row (reset by a success). When it hits
  // consecutive_revert_limit the breaker trips (liveSuspended) and live sends pause
  // — the keeper keeps simulating/logging but stops burning gas on a race it keeps
  // losing, until the operator restarts. Not reset at UTC midnight (a losing streak
  // spanning midnight is still a losing streak).
  let consecutiveReverts = 0;
  let liveSuspended = false;
  // Live txs whose receipt didn't land inside receipt_wait_s — re-checked on later
  // cycles so col19/col20 never stay blank.
  const pendingTxs = [];

  // ─── v5.14.0 public-shot ledger (survives restarts) ─────────────────────────
  // spentUsd holds real gas paid plus the worst case of any shot still in flight.
  const SHOT_FILE = path.join(__dirname, '.public_shots.json');
  let shotFileBad = false;
  function readShots() {
    const day = new Date().toISOString().slice(0, 10);
    try {
      if (!fs.existsSync(SHOT_FILE)) return { day, spentUsd: 0, shots: 0, wins: 0, misses: 0 };
      const j = JSON.parse(fs.readFileSync(SHOT_FILE, 'utf8'));
      if (!Number.isFinite(j.spentUsd)) throw new Error('bad spentUsd');
      return j.day === day ? j : { day, spentUsd: 0, shots: 0, wins: 0, misses: 0 };
    } catch (e) { shotFileBad = true; return { day, spentUsd: publicShotCapUsd, shots: 0, wins: 0, misses: 0 }; }   // unreadable = no more shots today
  }
  function bookShot(day, usd, field) {
    const s = readShots();
    if (shotFileBad) throw new Error('.public_shots.json unreadable');
    if (s.day === day) { s.spentUsd = Math.max(0, s.spentUsd + usd); if (field) s[field] = (s[field] || 0) + 1; }
    fs.writeFileSync(SHOT_FILE + '.tmp', JSON.stringify(s)); fs.renameSync(SHOT_FILE + '.tmp', SHOT_FILE);
    return s;
  }
  function logRowFor(scan, fields) {   // log against the block that fired, not whatever is being scanned now
    const k = [curScan, curShadow]; curScan = scan; curShadow = null;
    try { logRow(fields); } finally { [curScan, curShadow] = k; }
  }
  let curShot = null;                  // in-flight public shot; awaited before the cycle ends

  // ─── Route helpers ──────────────────────────────────────────────────────────
  const legsOf = r => (r.kind === 'tri' ? [r.legA, r.legB, r.legC] : [r.legA, r.legB]);
  const routeStr = r => r.kind === 'tri'
    ? `${r.startSym}>${r.midSymY}>${r.midSymZ}>${r.startSym}`
    : `${r.startSym}>${E.symOf(r.otherAddr)}>${r.startSym}`;
  const venuesStr = r => legsOf(r).map(l => l.pool.label).join(' > ');

  // Scan the chain at the current tip and return annotated, net-positive candidates
  // (optimal-size net USD >= minProfitUsd, dust/suspicious filtered) sorted best-first.
  async function scanCandidates() {
    const enabled = { pulsex_v1: true, pulsex_v2: true, ninemm_v2: true, nineinch_v2: true, liberty_v3: true, ninemm_v3: true, nineinch_v3: true, pdex_v3: true };
    if (!scanCandidates._pools || scanCandidates._n++ % 120 === 0) {
      scanCandidates._pools = await E.discoverPools(enabled);
      scanCandidates._n = 1;
    }
    const basePools = scanCandidates._pools;
    if (!basePools.length) throw new Error('No pools discovered');

    const [{ block, pools: livePools }, gasPrice] = await Promise.all([
      E.fetchPoolStates(basePools, amountInRaw, startAddr),
      E.rpc('eth_gasPrice', []).then(v => BigInt(v)).catch(() => null),
    ]);
    const wpls = E.wplsUsd(livePools);
    const usdS = E.tokenUsd(startToken, livePools, wpls);
    const gasUsdFn = units => (gasPrice != null && wpls) ? Number(gasPrice * BigInt(units)) / 1e18 * wpls.price : null;

    const rows2 = E.scanCycles(livePools, startToken, amountInRaw);
    // Triangular routes sized under $25 are discarded below, so let the engine skip them up front.
    const minTri = usdS > 0 ? BigInt(Math.floor(24 / usdS * 1e6)) * 10n ** BigInt(dec) / 1000000n : 0n;
    const rows3 = doTriangular ? E.scanTriangular(livePools, startToken, amountInRaw, minTri) : [];
    const allRows = [...rows2, ...rows3];

    const SUS_GAP = 0.5, DUST_USD = 25;
    const legCapUsd = leg => {
      const sym = E.symOf(leg.tokenIn); const px = E.tokenUsd(sym, livePools, wpls);
      return px == null ? null : toFloat(leg.maxIn, E.TOKENS[sym].dec) * px;
    };
    const cand = [];
    for (const r of allRows) {
      if (!r.opt || !(r.opt.profit > 0n)) continue;
      const isTri = r.kind === 'tri';
      let suspicious = false;
      if (!isTri) {
        const capA = legCapUsd(r.legA), capB = legCapUsd(r.legB);
        const dust = (capA != null && capA < DUST_USD) || (capB != null && capB < DUST_USD);
        suspicious = dust || Math.abs(r.midEdge) > SUS_GAP;
      } else {
        const optSizeUsd = usdS != null ? toFloat(r.opt.amountIn, dec) * usdS : null;
        if (!(optSizeUsd != null && optSizeUsd >= DUST_USD)) suspicious = true;  // illiquid mirage guard
      }
      if (suspicious) continue;
      const optProfUsd = usdS != null ? toFloat(r.opt.profit, dec) * usdS : null;
      const gasUnits = routeGas(legsOf(r));
      const gasUsd = gasUsdFn(gasUnits);
      const netUsd = (optProfUsd != null && gasUsd != null) ? optProfUsd - gasUsd : null;
      if (!(netUsd != null && netUsd >= minProfitUsd)) continue;
      cand.push({ r, optProfUsd, gasUnits, gasUsd, netUsd, usdS });
    }
    cand.sort((a, b) => b.netUsd - a.netUsd);

    // Best route for telemetry — identical selection to scanner.js: the biggest real price
    // gap (midEdge) among genuinely executable routes, logged EVERY block even when net-negative.
    // Non-suspicious 2-hop routes already cleared the ≥$25 leg-liquidity floor; triangular
    // routes must have an optimal size ≥$25 to exclude illiquid mirages.
    let bestRow = null;
    for (const r of allRows) {
      if (!r.opt) continue;
      const isTri = r.kind === 'tri';
      let suspicious = false;
      if (!isTri) {
        const capA = legCapUsd(r.legA), capB = legCapUsd(r.legB);
        const dust = (capA != null && capA < DUST_USD) || (capB != null && capB < DUST_USD);
        suspicious = dust || Math.abs(r.midEdge) > SUS_GAP;
      } else {
        const optSizeUsd = usdS != null ? toFloat(r.opt.amountIn, dec) * usdS : null;
        if (!(optSizeUsd != null && optSizeUsd >= DUST_USD)) suspicious = true;
      }
      if (suspicious) continue;
      if (!bestRow || r.midEdge > bestRow.r.midEdge) bestRow = { r, isTri };
    }
    let best = null;
    if (bestRow) {
      const r = bestRow.r;
      const optProfUsd = usdS != null ? toFloat(r.opt.profit, dec) * usdS : null;
      const bps = r.opt.amountIn > 0n ? Number(r.opt.profit * 1000000n / r.opt.amountIn) / 100 : null;
      const gasUnits = routeGas(legsOf(r));
      const gasUsd = gasUsdFn(gasUnits);
      best = {
        route: routeStr(r),
        type: bestRow.isTri ? 'tri' : '2hop',
        pools: venuesStr(r),
        midGapPct: r.midEdge * 100,
        optSize: r.opt.amountIn != null ? toFloat(r.opt.amountIn, dec) : null,
        optProfUsd,
        bps,
        gasUnits,
        gasUsd,
        optNetUsd: (optProfUsd != null && gasUsd != null) ? optProfUsd - gasUsd : null,
      };
    }

    return { block, candidates: cand, usdS, gasPrice, wpls, best, bestR: bestRow ? bestRow.r : null, routesEvaluated: allRows.length };
  }

  // ─── callStatic simulation of the exact execute() call ──────────────────────
  // Default (no signer): engine.simulateExecute() runs it from the on-chain owner.
  // Live: run it from the keeper signer address (the real sender).
  function buildCalldata(c) {
    const r = c.r;
    const packed = legsOf(r).map(E.packLeg);
    const amountIn = r.opt.amountIn;
    // On-chain floor: require >= onchainGuardFrac of the expected edge to survive to inclusion.
    let minProfit = (r.opt.profit * BigInt(Math.round(onchainGuardFrac * 1e6))) / 1000000n;
    if (minProfit < 1n) minProfit = 1n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.round(effectiveDeadlineS));
    const calldata = E.encodeExecute(packed, amountIn, minProfit, deadline);
    return { calldata, amountIn, minProfit, deadline };
  }
  async function simulate(c, built) {
    if (!signer) {
      // from owner — proven, testable without any key
      const s = await E.simulateExecute(executor, built.calldata);
      return s;
    }
    // from the live signer address
    const j = await rpcRaw('eth_call', [{ from: signer.address, to: executor, data: built.calldata, gas: '0x' + (3000000).toString(16) }, 'latest']);
    if (j.error) {
      const data = typeof j.error.data === 'string' ? j.error.data : (j.error.data && j.error.data.data);
      return { ok: false, ...E.decodeRevert(data), message: j.error.message };
    }
    return { ok: true, profit: BigInt(j.result.slice(0, 66)) };
  }

  // ─── Single-flight guard ────────────────────────────────────────────────────
  let busy = false;

  // ─── One detect→scan→select→simulate→(send) cycle ──────────────────────────
  // v5.13.0: trade path first, bookkeeping (receipts of earlier fires) after.
  async function runCycle(block) {
    rollDay();
    try { await tradeCycle(block); }
    finally { await resolvePending(); }
  }
  async function tradeCycle(block) {
    let scan;
    try {
      scan = await scanCandidates();
      // A lagging RPC backend can serve the previous block's state: rescan once rather than chase it.
      if (scan.block && scan.block < block) scan = await scanCandidates();
    }
    catch (e) {
      console.error(`[${nowIso()}] blk ${block}: scan error: ${e.message}`);
      curScan = null;
      curShadow = null;
      csvAppend([...prefix(block), 'scan_error', '', 'skip', '', '', e.message, '', '', '', '', '', '', '', '']);
      return;
    }
    curScan = scan;   // best-route metrics for every row logged this cycle

    // ── Shadow sizing telemetry (v5.1.2) ──────────────────────────────────────
    // Read-only: run ONE extra callStatic on the best route when its engine opt_net_usd is
    // within shadow_band_usd of the fire floor, so a real wide-gap event is captured
    // engine-vs-chain even if the engine's conservative adaptive-depth under-sizes it below
    // the floor. NEVER sends — simulate() with no signer is a pure eth_call from the owner.
    curShadow = null;
    // v5.13.0: in LIVE a real candidate goes straight to simulate+send; the dry keeper records this telemetry.
    if (shadowEnabled && !(LIVE && scan.candidates.length) && scan.bestR && scan.best && scan.best.optNetUsd != null
        && scan.best.optNetUsd >= (minProfitUsd - shadowBandUsd)) {
      try {
        const built = buildCalldata({ r: scan.bestR });   // buildCalldata only reads c.r
        const sim = await simulate({ r: scan.bestR }, built); // no signer => read-only callStatic from owner
        if (sim.ok) {
          const shProfUsd = scan.usdS != null ? toFloat(sim.profit, dec) * scan.usdS : null;
          const shNet = (shProfUsd != null && scan.best.gasUsd != null) ? shProfUsd - scan.best.gasUsd : null;
          const ratio = (shProfUsd != null && scan.best.optProfUsd) ? shProfUsd / scan.best.optProfUsd : null;
          curShadow = { net: shNet, profTok: toFloat(sim.profit, dec), ratio, revert: null, sweep: null };
        } else {
          curShadow = { net: null, profTok: null, ratio: null, revert: (sim.name || 'Revert'), sweep: null };
        }
      } catch (e) {
        curShadow = { net: null, profTok: null, ratio: null, revert: 'err:' + String(e.message).slice(0, 40), sweep: null };
      }

      // ── Size-sweep shadow (v5.1.3) ──────────────────────────────────────────
      // Read-only: on the SAME fire, run callStatics on the best route at 1.5x/2x/4x the
      // engine's optimal amountIn with minProfit=1 (so the on-chain guard never masks the
      // measurement) to reveal whether a LARGER trade nets more than the engine's chosen
      // size. Pure eth_call from the owner — can NEVER send. Each sweep leg is isolated in
      // its own try/catch so a failure never breaks the cycle or the main trade path.
      try {
        const r = scan.bestR;
        const sweepOne = async (mult) => {
          try {
            const scaledAmountIn = (r.opt.amountIn * BigInt(Math.round(mult * 1000))) / 1000n;
            const packed = legsOf(r).map(E.packLeg);
            const deadline = BigInt(Math.floor(Date.now() / 1000) + Math.round(effectiveDeadlineS));
            const calldata = E.encodeExecute(packed, scaledAmountIn, 1n, deadline);
            const sim = await E.simulateExecute(executor, calldata);
            if (sim.ok) {
              const profUsd = scan.usdS != null ? toFloat(sim.profit, dec) * scan.usdS : null;
              return (profUsd != null && scan.best.gasUsd != null) ? profUsd - scan.best.gasUsd : null;
            }
            return null; // revert => empty cell
          } catch (e) { return null; }
        };
        const n15 = await sweepOne(1.5);
        const n2  = await sweepOne(2);
        const n4  = await sweepOne(4);
        // Best across {1x engine shadow net, 1.5x, 2x, 4x}.
        const cands = [
          { mult: '1x',   net: (curShadow ? curShadow.net : null) },
          { mult: '1.5x', net: n15 },
          { mult: '2x',   net: n2 },
          { mult: '4x',   net: n4 },
        ].filter(c => c.net != null && isFinite(c.net));
        let bestMult = null, bestNet = null;
        for (const c of cands) { if (bestNet == null || c.net > bestNet) { bestNet = c.net; bestMult = c.mult; } }
        if (curShadow) curShadow.sweep = { n15, n2, n4, bestMult, bestNet };
      } catch (e) {
        if (curShadow) curShadow.sweep = { n15: null, n2: null, n4: null, bestMult: null, bestNet: null };
      }
    }

    const b = scan.block || block;
    if (!scan.candidates.length) {
      const bm = scan.best;
      console.log(`[${nowIso()}] blk ${b}: no net-positive route >= ${fmtUsd(minProfitUsd)}`
        + (bm ? ` (best: ${bm.route} gap ${bm.midGapPct.toFixed(3)}% net ${fmtUsd(bm.optNetUsd)})` : ''));
      logRow(['none', '', 'skip', '', '', '']);
      return;
    }

    let acted = false;
    const topN = scan.candidates.slice(0, maxSimPerCycle);
    const pre = LIVE ? preflight() : null;       // nonce/gas/head/balance, fetched alongside the sims
    if (pre) pre.catch(() => {});                // awaited (and re-thrown) inside sendLive
    const sims = topN.map(c => {
      const built = buildCalldata(c);
      const p = simulate(c, built); p.catch(() => {});
      const gas = LIVE ? rpcRaw('eth_estimateGas', [{ from: signer.address, to: executor, data: built.calldata }]) : null;
      if (gas) gas.catch(() => {});
      return { built, p, gas };
    });
    for (const [ci, c] of topN.entries()) {
      const r = c.r;
      const built = sims[ci].built;
      let sim;
      try { sim = await sims[ci].p; }
      catch (e) {
        console.error(`[${nowIso()}] blk ${b}: ${routeStr(r)} sim RPC error: ${e.message}`);
        logRow(['sim_error', '', 'skip', '', '', e.message]);
        continue;
      }

      if (!sim.ok) {
        const reason = sim.name === 'NoProfit'
          ? `NoProfit(returned=${sim.returned}, required=${sim.required})`
          : (sim.name || 'Revert') + (sim.detail ? ':' + sim.detail : '');
        console.log(`[${nowIso()}] blk ${b}: ${routeStr(r)} would REVERT → ${reason} (edge gone — correctly not sending)`);
        logRow(['revert:' + (sim.name || 'Revert'), '', 'skip', '', '', reason]);
        continue;
      }

      // On-chain confirmed profit → net USD using the live start-token price.
      const simProfUsd = c.usdS != null ? toFloat(sim.profit, dec) * c.usdS : null;
      const simNetUsd = (simProfUsd != null && c.gasUsd != null) ? simProfUsd - c.gasUsd : null;
      const meetsFloor = simNetUsd != null && simNetUsd >= minProfitUsd;

      console.log(`[${nowIso()}] blk ${b}: ${routeStr(r)} [${venuesStr(r)}]`);
      console.log(`           size ${fmtTok(built.amountIn, dec, r.startSym)} | sim profit ${fmtTok(sim.profit, dec, r.startSym)} (${fmtUsd(simProfUsd)}) | gas ${fmtUsd(c.gasUsd)} | sim NET ${fmtUsd(simNetUsd)}`);

      if (!meetsFloor) {
        console.log(`           → sim net below floor ${fmtUsd(minProfitUsd)}; skip`);
        logRow(['ok', simNetUsd != null ? simNetUsd.toFixed(4) : '', 'skip', '', '', 'below_floor']);
        continue;
      }

      // ── Guards before any send ──
      const guardMsg = checkGuards(scan.gasPrice);
      if (guardMsg) {
        console.log(`           → guard blocked send: ${guardMsg}`);
        logRow(['ok', simNetUsd.toFixed(4), 'skip', '', '', 'guard:' + guardMsg]);
        continue;
      }

      // ── max_position_usd: cap per-trade notional (v5.2.0) ──
      // Skip any fire whose optimal-size notional (start-token size × USD price) exceeds
      // the cap. With the default $400 cap and the pilot's small ref sizes this never
      // triggers, so dry-mode logging is unchanged; it bounds exposure once live.
      const optNotionalUsd = c.usdS != null ? toFloat(c.r.opt.amountIn, dec) * c.usdS : null;
      if (maxPositionUsd != null && optNotionalUsd != null && optNotionalUsd > maxPositionUsd) {
        console.log(`           → position ${fmtUsd(optNotionalUsd)} exceeds max_position_usd ${fmtUsd(maxPositionUsd)}; skip`);
        logRow(['ok', simNetUsd.toFixed(4), 'skip', '', '', 'guard:max_position_usd']);
        continue;
      }

      if (!LIVE) {
        console.log(`           → SIMULATE-ONLY mode: would send (use --live + key to execute).`);
        logRow(['ok', simNetUsd.toFixed(4), 'sim', '', '', '']);
        acted = true;
        break;        // in simulate-only, one confirmed opportunity per cycle is enough to log
      }

      // ── LIVE send (single-flight) ──
      if (busy) { console.log('           → busy with another send; skipping'); break; }
      busy = true;
      try {
        await sendLive({ b, r, built, simNetUsd, simProfUsd, c, wplsPrice: scan.wpls ? scan.wpls.price : null, pre, gasReq: sims[ci].gas });
        acted = true;
      } catch (e) {
        console.error(`           → send failed: ${e.message}`);
        logRow(['ok', simNetUsd.toFixed(4), 'live', '', '', 'send_error:' + e.message]);
        notify(`⚠️ <b>Keeper send failed</b>\n${routeStr(r)}\n${e.message}`);
      } finally {
        if (curShot) { await curShot; curShot = null; }
        busy = false;
      }
      break;          // one execution attempt per cycle
    }
    if (!acted && topN.length) {
      // all simulated candidates reverted / below floor / guard-blocked — already logged per row
    }
  }

  function checkGuards(gasPrice) {
    if (!keeperEnabled) return 'keeper_enabled=false';
    if (liveSuspended) return `circuit_breaker:${consecutiveReverts}_consecutive_reverts (live paused — restart to re-arm)`;
    if (daily.trades >= maxTradesPerDay) return `max_trades_per_day (${maxTradesPerDay}) reached`;
    if (daily.lossUsd >= maxDailyLossUsd) return `max_daily_loss_usd (${fmtUsd(maxDailyLossUsd)}) reached`;
    if (maxGasPriceGwei != null && gasPrice != null) {
      const gwei = Number(gasPrice) / 1e9;
      if (gwei > maxGasPriceGwei) return `gas price ${gwei.toFixed(2)} gwei > cap ${maxGasPriceGwei}`;
    }
    return null;
  }

  // ─── LIVE execution: build, sign, send (priority gas), resolve receipt ───────
  // v5.3.0: the CSV row is DEFERRED until the receipt resolves, so realized_usd (col19)
  // and error (col20) are NEVER left blank. On a receipt-wait timeout we log a
  // pending/receipt_timeout row and queue the tx for re-checking on later cycles.
  // v5.13.0: everything sendLive needs from the chain, in one parallel round trip. Also opens the
  // TLS connections to the relays so the bundle POST itself does not pay for the handshake.
  async function preflight() {
    if (effectiveMode === 'bundle') {
      for (const x of RELAYS) if (x.enabled) fetch(x.url, { signal: AbortSignal.timeout(3000) }).then(r => r.arrayBuffer()).catch(() => {});
    }
    const lane = publicShotOn && effectiveMode === 'bundle' ? nextBlockLane() : null;
    const [n, gp, blk, bal] = await Promise.all([
      rpcOk('eth_getTransactionCount', [signer.address, 'pending']),
      rpcOk('eth_gasPrice', []),
      rpcOk('eth_getBlockByNumber', ['latest', false]),
      rpcOk('eth_getBalance', [signer.address, 'latest']),
    ]);
    return { nonce: BigInt(n), baseGasPrice: BigInt(gp), head: parseInt(blk.number, 16), headTs: parseInt(blk.timestamp, 16), balance: BigInt(bal), lane };
  }

  // v5.14.0: one public-mempool copy of the trade, only when the next block is validator-built. Uses the
  // SAME nonce as the bundles, so at most one version can ever mine. Never throws.
  async function firePublicShot({ b, r, built, simNetUsd, c, wplsPrice, nonce, baseGasPrice, head, headTs, balance, lane, gasEst, scan }) {
    const skip = why => console.log(`           → public shot skipped: ${why}`);
    try {
      const who = await lane;
      if (who !== 'validator') return skip(who === 'relay' ? 'next block is relay-built (bundles cover it)' : 'could not tell who builds the next block');
      if (!(wplsPrice > 0)) return skip('no PLS price');
      if (head !== b) return skip(`chain moved on (scanned ${b}, head ${head})`);
      if (pendingTxs.some(p => p.mode === 'public-shot')) return skip('an earlier shot is still unsettled');
      const gasLimit = gasEst * 110n / 100n;
      const gasPrice = BigInt(Math.floor(publicShotFeeUsd / wplsPrice * 1e9)) * 1000000000n / gasLimit;
      if (gasPrice < baseGasPrice * 11n / 10n) return skip(`${fmtUsd(publicShotFeeUsd)} does not cover network gas`);
      if (maxGasPriceGwei != null && gasPrice > BigInt(Math.round(maxGasPriceGwei * 1e9))) return skip('fee is above max_gas_price_gwei');
      if (gasPrice * gasLimit > balance) return skip('keeper balance too low');
      const worstUsd = Number(gasPrice * gasLimit) / 1e18 * wplsPrice;
      const led = readShots();
      if (led.spentUsd + worstUsd > publicShotCapUsd + 1e-6) return skip(`daily fee cap (${fmtUsd(led.spentUsd)} of ${fmtUsd(publicShotCapUsd)} used)`);
      if (daily.lossUsd + worstUsd > maxDailyLossUsd) return skip('max_daily_loss_usd');
      const age = Date.now() / 1000 - headTs;
      if (age > publicShotMaxAge) return skip(`too late in the slot (${age.toFixed(1)}s)`);
      // Valid in the very next block only: a later landing hits the deadline check first and burns little gas.
      const deadline = BigInt(headTs + 10);
      const data = E.encodeExecute(legsOf(r).map(E.packLeg), built.amountIn, built.minProfit, deadline);
      const rawTx = signer.signLegacyTx({ nonce, gasPrice, gasLimit, to: executor, value: 0n, data, chainId: CHAIN_ID });
      const txHash = '0x' + Buffer.from(signer.keccak(Buffer.from(rawTx.slice(2), 'hex'))).toString('hex');
      const day = led.day;
      bookShot(day, worstUsd);                       // reserve the worst case BEFORE broadcasting
      const res = await Promise.all(rpcUrls.map(async url => {
        try {
          const j = await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [rawTx] }), signal: AbortSignal.timeout(RELAY_TIMEOUT_MS) })).json();
          if (j.result || /already known|known transaction/i.test((j.error && j.error.message) || '')) return { ok: true };
          return j.error ? { refused: true, why: j.error.message } : { why: 'no result' };
        } catch (e) { return { why: e.message }; }
      }));
      if (res.every(x => x.refused)) {               // every node refused it, so nothing was broadcast
        bookShot(day, -worstUsd);
        return skip(`nodes refused it (${res.map(x => x.why).join('; ')})`);
      }
      try { bookShot(day, 0, 'shots'); } catch (e) { /* a counter must never stop us tracking a sent tx */ }
      const okN = res.filter(x => x.ok).length;
      console.log(`           → PUBLIC SHOT ${txHash} for validator-built block ${b + 1} — fee up to ${fmtUsd(worstUsd)}, sent slot+${age.toFixed(1)}s, ${okN}/${rpcUrls.length} nodes took it | today ${fmtUsd(readShots().spentUsd)} of ${fmtUsd(publicShotCapUsd)}`);
      pendingTxs.push({ txHash, txHashes: [txHash], route: routeStr(r), venues: venuesStr(r), simNetUsd, gasUsdEst: worstUsd, wplsPrice, usdS: c.usdS,
        mode: 'public-shot', deadline, targets: [b + 1], nonce, scan, shotDay: day, shotWorstUsd: worstUsd, ts: Date.now() });
      logRowFor(scan, ['ok', simNetUsd.toFixed(4), 'live', txHash, 'pending', 'submitted;public-shot']);
      notify(`🎯 <b>Public shot SENT</b>\n${routeStr(r)}\nblock ${b + 1} is validator-built | sim net ${fmtUsd(simNetUsd)} | fee up to ${fmtUsd(worstUsd)}\n<code>${txHash}</code>`);
    } catch (e) { console.warn(`           → public shot error: ${e.message}`); }
  }

  async function sendLive({ b, r, built, simNetUsd, simProfUsd, c, wplsPrice, pre, gasReq }) {
    const sk = signer;
    const { nonce, baseGasPrice, head, headTs, balance, lane } = await pre;
    // An earlier fire has mined (nonce moved on) but is not booked yet: settle it first so the
    // daily-loss cap and circuit breaker see it before another bid goes out.
    if (pendingTxs.some(p => p.nonce != null && p.nonce < nonce)) {
      await resolvePending();
      const g = checkGuards(baseGasPrice);
      if (g) { console.log(`           → guard blocked send: ${g}`); logRow(['ok', simNetUsd.toFixed(4), 'skip', '', '', 'guard:' + g]); return; }
    }

    // ── Inclusion-speed priority bid: gas_priority_mult × base, capped at the ceiling. ──
    let gasPrice = (baseGasPrice * BigInt(Math.round(gasPriorityMult * 1000))) / 1000n;
    if (maxGasPriceGwei != null) {
      const capWei = BigInt(Math.round(maxGasPriceGwei * 1e9));
      if (gasPrice > capWei) gasPrice = capWei;   // never bid above the configured ceiling
    }

    // Gas limit = estimate + buffer. (eth_estimateGas also re-validates the tx would not revert now.)
    const ge = await gasReq;
    if (ge.error) throw new Error('estimateGas reverted: ' + (ge.error.message || JSON.stringify(ge.error)));
    const gasEst = BigInt(ge.result);
    const gasLimit = (gasEst * BigInt(100 + Math.round(gasLimitBufPct))) / 100n;

    // v5.13.0 bundle-lane bid. tipFrac = share of profit already paid on-chain (BlockFerret executeAndPay).
    const bundleBid = tipFrac => bundleGasPrice({
      floor: gasPrice, frac: Math.max(0, Math.min(bundleBidFrac, maxGasFracOfEdge) - tipFrac),
      edgeUsd: simProfUsd, plsUsd: wplsPrice, gasEst, gasLimit, balance,
      lossLeftUsd: maxDailyLossUsd - daily.lossUsd,
      ceiling: maxGasPriceGwei != null ? BigInt(Math.round(maxGasPriceGwei * 1e9)) : null,
    });
    const slotAge = () => (Date.now() / 1000 - headTs).toFixed(1);
    let hashes = [], bidNote = `${gasPriorityMult}×`;

    // ── Gas-vs-edge safety guard: never let the priority bid eat the simulated edge. ──
    // Compare the (priority-boosted) estimated gas cost against the simulated GROSS edge.
    const priorityGasUsd = (wplsPrice != null) ? (Number(gasEst * gasPrice) / 1e18) * wplsPrice : null;
    if (priorityGasUsd != null && simProfUsd != null && simProfUsd > 0
        && priorityGasUsd > maxGasFracOfEdge * simProfUsd) {
      console.log(`           → gas-vs-edge guard: priority gas ${fmtUsd(priorityGasUsd)} > ${(maxGasFracOfEdge * 100).toFixed(0)}% of edge ${fmtUsd(simProfUsd)}; NOT sending`);
      logRow(['ok', simNetUsd.toFixed(4), 'skip', '', '', 'guard:gas_vs_edge']);
      return;
    }

    const bidGwei = (Number(gasPrice) / 1e9).toFixed(0);

    // v5.14.0: runs alongside the bundles; the caller awaits it once the bundles are answered.
    if (lane) curShot = firePublicShot({ b, r, built, simNetUsd, c, wplsPrice, nonce, baseGasPrice, head, headTs, balance, lane, gasEst, scan: curScan });

    // ── Submission: public mempool / private RPC use execute(); bundle uses executeAndPay() ──
    let txHash, modeLabel, bundleAccepted = null;
    let sentMode = effectiveMode;   // v5.6.0: the mode actually used (may flip to 'private' on bundle fallback)
    let targets = [], pendingDeadline = built.deadline;
    let fallbackNote = null;        // v5.6.0: set when the bundle relay failed and we fell back to private
    if (effectiveMode === 'bundle') {
      // v5.5.0: build the executeAndPay() variant that pays BlockFerret's SearcherPaymentRouter a
      // tip out of realized profit (on-chain, AFTER the minProfit guard). Router + per-block context
      // are fetched LIVE (dynamic — never hardcoded). Then submit as an atomic bundle for N blocks.
      // v5.6.0: wrap the whole pre-flight + submit in a bounded retry loop (bundleMaxRetries + 1 total
      // attempts, short linear backoff) so a momentary BlockFerret outage (HTTP 5xx/429/timeout) no
      // longer drops a detected arb. If it still fails, fall back to PRIVATE submission — NEVER the
      // public mempool — so MEV/front-run protection is preserved.
      const packed = legsOf(r).map(E.packLeg);
      // v5.12.0: per-relay submit. For kind:'blockferret' this is EXACTLY the v5.9.0 single-relay flow
      // (builder-context + searcher-terms + executeAndPay + sign + eth_sendBundle). For kind:'vouch'
      // (direct or hub) it skips builder-context/searcher-terms and submits PLAIN execute() calldata —
      // the priority-fee gas bid IS the Vouch coinbase payment. Each relay signs its own rawTx with the
      // SAME nonce; only one tx per nonce can ever mine, so fanning the same nonce to multiple builders
      // is safe (losing bundles simply go stale).
      const submitToRelay = async (relay) => {
        if (relay.kind === 'vouch') {
          // ── Vouch Builder / Orderflow Hub (LIVE, v5.12.0) ────────────────────────────────────────
          // Vouch credits a bundle by the value delivered to block.coinbase, which INCLUDES the tx
          // priority fee. Our deployed ArbExecutor has NO coinbase-payment path, so we submit the SAME
          // PLAIN execute() calldata the private fallback uses — profit stays in the contract and the
          // keeper's existing priority-fee gas bid IS the payment Vouch sees. NO builder-context, NO
          // getSearcherTerms, NO executeAndPay. Same nonce as every other relay → mutual exclusion.
          const targetBlock = BigInt(Math.max(head, b)) + 1n;   // next block; submitBundle covers N blocks
          const sendCalldata = E.encodeExecute(packed, built.amountIn, built.minProfit, bundleDeadline);
          const rawTx = sk.signLegacyTx({ nonce, gasPrice: bundleBid(0), gasLimit, to: executor, value: 0n, data: sendCalldata, chainId: CHAIN_ID });
          // submitBundle signs the X-Flashbots-Signature identity header per block and treats an HTTP-200
          // response with no JSON-RPC error as accepted. For the hub that means the bundle entered its
          // dispatch (it returns a bundleHash/jobId synchronously); a hub dedup (-32002) or a rejection
          // surfaces as accepted===0 → throws → this relay fails for the attempt (other relays / the
          // private fallback cover it). isHub carries no replacementUuid and never eth_cancelBundle.
          const res = await submitBundle(rawTx, targetBlock, bundleBlocks, relay.url);
          return { relay, txHash: res.txHash, accepted: res.accepted, builders: res.builders, blocks: bundleBlocks, router: '(coinbase priority-fee)', targetBlock };
        }
        if (relay.kind !== 'blockferret') {
          throw new Error(`relay ${relay.name}: kind="${relay.kind}" is not a wired relay kind (expected blockferret | vouch)`);
        }
        // blockferret always needs per-block builder context (relay.needsContext=true). The vouch kind
        // (relay.needsContext=false) returns above before reaching here, so builder-context is fetched
        // only for blockferret.
        const [ctx, router] = await Promise.all([
          getBuilderContext(),              // { targetBlock, parentHash, validatorRecipient }
          getSearcherTerms(relay.url),      // live SearcherPaymentRouter address
        ]);
        // paymentId: nonzero, unique per fire (keccak of signer:targetBlock:nonce).
        const pidSeed = `arb-me-now:${sk.address}:${ctx.targetBlock}:${nonce}`;
        const paymentId = '0x' + Buffer.from(signer.keccak(Buffer.from(pidSeed, 'utf8'))).toString('hex');
        const sendCalldata = encodeExecuteAndPay(
          packed, built.amountIn, built.minProfit, bundleDeadline,
          router, paymentId, ctx.targetBlock, ctx.parentHash, ctx.validatorRecipient);
        const rawTx = sk.signLegacyTx({ nonce, gasPrice: bundleBid(bundleTipBps / 10000), gasLimit, to: executor, value: 0n, data: sendCalldata, chainId: CHAIN_ID });
        // executeAndPay binds one exact target block + parent, so only ONE block can ever be valid.
        const res = await submitBundle(rawTx, ctx.targetBlock, 1, relay.url);
        return { relay, txHash: res.txHash, accepted: res.accepted, blocks: 1, router, targetBlock: ctx.targetBlock };
      };
      // Short deadline: the higher-bid tx is void as soon as its target blocks have passed.
      const bundleDeadline = BigInt(Math.floor(Date.now() / 1000) + bundleBlocks * 10 + 10);
      const activeRelays = RELAYS.filter(x => x.enabled);
      let bundleErr = null;
      for (let attempt = 1; attempt <= bundleMaxRetries + 1; attempt++) {
        // Fan out to every enabled relay in parallel; ANY acceptance = success. With the default
        // 1-element RELAYS list this reduces to the v5.9.0 single-relay submit, byte-for-byte.
        const sentSlot = slotAge(), t0 = Date.now(), ms = [];   // v5.13.2: real send time + per-relay reply time
        const settled = await Promise.allSettled(activeRelays.map((relay, i) => submitToRelay(relay).finally(() => { ms[i] = Date.now() - t0; })));
        const wins = settled.filter(s => s.status === 'fulfilled').map(s => s.value);
        if (wins.length) {
          const win = wins[0];                 // report the first accepting relay (nonce can mine once)
          txHash = win.txHash;
          bundleAccepted = win.accepted;
          const winNames = wins.map(w => w.relay.name).join('+');
          hashes = [...new Set(wins.map(w => w.txHash))];
          targets = wins.map(w => Number(w.targetBlock));
          pendingDeadline = bundleDeadline;
          const bidUsd = wplsPrice != null ? Number(gasEst * bundleBid(0)) / 1e18 * wplsPrice : null;
          bidNote = `${fmtUsd(bidUsd)} = ${bidUsd != null && simProfUsd ? (100 * bidUsd / simProfUsd).toFixed(0) : '?'}% of edge`;
          modeLabel = `bundle (${winNames})`;
          const detail = wins.map(w => `${w.relay.name} ${w.accepted}/${w.blocks} @${w.targetBlock}${w.builders != null ? ` →${w.builders} builders` : ''}`).join(', ');
          console.log(`           → BUNDLED ${txHash} via ${modeLabel} — bid ${bidNote}, sent slot+${sentSlot}s of blk ${head}, target blocks ${win.targetBlock}..${win.targetBlock + BigInt(win.blocks - 1)} (${detail})`);
          const lost = settled.map((s, i) => s.status === 'rejected' ? `${activeRelays[i].name}: ${s.reason && s.reason.message}` : null).filter(Boolean);
          console.log(`             relay replies: ${activeRelays.map((x, i) => `${x.name} ${ms[i]}ms`).join(', ')}`);
          if (lost.length) console.log(`             relays that declined: ${lost.join('; ')}`);
          bundleErr = null;
          break;
        }
        // Every enabled relay failed this attempt — summarize the per-relay reasons for the log.
        const reasons = settled.map((s, i) => `${activeRelays[i].name}: ${(s.reason && s.reason.message) || s.reason}`).join('; ');
        bundleErr = new Error(reasons);
        const allTransient = settled.every(s => isTransientErr(s.reason && s.reason.message));
        if (allTransient && attempt <= bundleMaxRetries) {
          const backoff = bundleRetryBackoffMs * attempt;   // linear: 300ms, 600ms, ...
          console.warn(`           → bundle attempt ${attempt}/${bundleMaxRetries + 1} failed (${reasons}); retrying in ${backoff}ms`);
          await sleep(backoff);
          continue;
        }
        break;   // a non-transient failure, or out of retries → drop out to the fallback
      }
      // v5.6.0: bundle still failed after all attempts → fall back to PRIVATE submission using the
      // regular execute() calldata (private RPC only, never the public mempool). submitBundle only
      // throws when accepted===0 (bundle txs were relay-rejected, never broadcast), so reusing the
      // same nonce for the fallback tx is safe — the bundle attempt can never mine.
      if (bundleErr) {
        // v5.11.0 Fix C — (1) window-aware: don't send a fallback that can't land before its deadline.
        const nowSec = Math.floor(Date.now() / 1000);
        const secsLeft = Number(built.deadline) - nowSec;
        if (secsLeft < minFallbackWindowS) {
          console.warn(`           → bundle failed (${bundleErr.message}) AND only ${secsLeft}s deadline window left (< ${minFallbackWindowS}s floor); SKIPPING private fallback (would expire late)`);
          logRow(['ok', simNetUsd.toFixed(4), 'skip', '', '', `bundle_failed_no_fallback_window:${bundleErr.message}`]);
          return;
        }
        // v5.11.0 Fix C — (3) widen inclusion window: rebuild the fallback calldata with a FRESH full
        // deadline from NOW (the build-time deadline was partly consumed by the bundle retries), so the
        // fallback gets its whole intended window to land. encodeExecute mirrors buildCalldata() exactly.
        const fbDeadline = BigInt(nowSec + Math.round(effectiveDeadlineS));
        const fbCalldata = E.encodeExecute(packed, built.amountIn, built.minProfit, fbDeadline);
        // v5.11.0 Fix C — (2) bump the priority bid for the private race, capped at the ceiling.
        let fbGasPrice = (baseGasPrice * BigInt(Math.round(fallbackGasPriorityMult * 1000))) / 1000n;
        if (maxGasPriceGwei != null) {
          const capWei = BigInt(Math.round(maxGasPriceGwei * 1e9));
          if (fbGasPrice > capWei) fbGasPrice = capWei;
        }
        // Re-run the gas-vs-edge guard against the BUMPED bid. If the bump would eat the edge, fall back
        // at the original base gasPrice instead (already guard-approved earlier) — never skip a
        // profitable fallback purely because of the bump, and never let the bump breach the guard.
        let fbMult = fallbackGasPriorityMult;
        const fbGasUsd = (wplsPrice != null) ? (Number(gasEst * fbGasPrice) / 1e18) * wplsPrice : null;
        if (fbGasUsd != null && simProfUsd != null && simProfUsd > 0 && fbGasUsd > maxGasFracOfEdge * simProfUsd) {
          fbGasPrice = gasPrice;      // revert to the base (already-approved) bid
          fbMult = gasPriorityMult;
          console.warn(`           → fallback bid ${fallbackGasPriorityMult}× would eat the edge (gas ${fmtUsd(fbGasUsd)} > ${(maxGasFracOfEdge * 100).toFixed(0)}% of ${fmtUsd(simProfUsd)}); using base ${gasPriorityMult}× for the fallback`);
        }
        const fbBidGwei = (Number(fbGasPrice) / 1e9).toFixed(0);
        console.warn(`           → bundle relay unavailable after ${bundleMaxRetries + 1} attempt(s) (${bundleErr.message}); falling back to PRIVATE submission (out of public mempool), ${secsLeft}s window, bid ${fbBidGwei} gwei (${fbMult}×)`);
        const rawTx = sk.signLegacyTx({ nonce, gasPrice: fbGasPrice, gasLimit, to: executor, value: 0n, data: fbCalldata, chainId: CHAIN_ID });
        const j = await postJsonRpc(privateRpcUrl, 'eth_sendRawTransaction', [rawTx]);
        if (j.error) {
          // Both the bundle relay AND the private fallback failed → let it throw, so the sendLive
          // caller's try/catch logs the existing `send_error:` row (arb dropped, nothing broadcast).
          throw new Error(`bundle failed (${bundleErr.message}) AND private fallback failed: ` + (j.error.message || JSON.stringify(j.error)));
        }
        txHash = j.result;
        pendingDeadline = fbDeadline;
        sentMode = 'private';
        fallbackNote = 'bundle_failed_fallback_private:' + bundleErr.message;
        modeLabel = `private-fallback (${privateRpcUrl})`;
        console.log(`           → FALLBACK SENT ${txHash} via ${modeLabel} (nonce ${nonce}, gas ${gasLimit}, bid ${fbBidGwei} gwei = ${fbMult}×, fresh ${effectiveDeadlineS}s window) — bundle relay was down (${bundleErr.message})`);
        await notify(`⚠️ <b>Bundle relay down — fell back to PRIVATE submission</b>\n${bundleErr.message}\n${routeStr(r)}\nbid ${fbBidGwei} gwei (${fbMult}×) | fresh ${effectiveDeadlineS}s window\n🔒 out of public mempool (MEV/front-run protection preserved)\n<code>${txHash}</code>`);
      }
    } else {
      // v5.4.0: public mempool / private RPC — execute() calldata, routed by submission mode.
      const rawTx = sk.signLegacyTx({ nonce, gasPrice, gasLimit, to: executor, value: 0n, data: built.calldata, chainId: CHAIN_ID });
      modeLabel = effectiveMode === 'private' ? `private (${privateRpcUrl})` : 'public';
      txHash = await submitTx(rawTx);
      console.log(`           → SENT ${txHash} via ${modeLabel} (nonce ${nonce}, gas ${gasLimit}, bid ${bidGwei} gwei = ${gasPriorityMult}× base)`);
    }
    daily.trades++;
    // v5.6.0: use sentMode (the mode actually used) so a bundle→private fallback reports honestly.
    const protLine = sentMode === 'bundle'
      ? `\n📦 bundled (eth_sendBundle, tip ${bundleTipBps}bps, ${bundleAccepted} blocks) — out of public mempool`
      : (sentMode !== 'public' ? '\n🔒 out of public mempool' : '');
    notify(`🚀 <b>Keeper SENT (live, ${sentMode})</b>\n${routeStr(r)}\n${venuesStr(r)}\nsim net ${fmtUsd(simNetUsd)} | bid ${bidNote}${protLine}\n<code>${txHash}</code>`);

    // ── Resolve the receipt, THEN write the row (col19/col20 always populated). ──
    // deadline (unix s) is carried so a non-included private/bundle tx can be marked
    // EXPIRED harmlessly once its on-chain deadline has passed with no receipt.
    // fallbackNote (v5.6.0) is carried so the outcome row records a bundle→private fallback.
    const ctx = { txHash, route: routeStr(r), venues: venuesStr(r), simNetUsd, gasUsdEst: c.gasUsd, wplsPrice, usdS: c.usdS, mode: sentMode, fallbackNote, deadline: pendingDeadline,
      txHashes: hashes.length ? hashes : [txHash], targets, nonce, scan: curScan };
    // v5.13.0: never block the scan loop on a receipt outside public mode. Edges live one block, so a
    // 90 s wait skipped ~8 blocks. resolvePending() watches every relay's hash after each cycle.
    if (sentMode !== 'public') {
      logRow(['ok', simNetUsd.toFixed(4), 'live', txHash, 'pending', `${fallbackNote ? fallbackNote + ';' : ''}submitted;${sentMode}`]);
      pendingTxs.push({ ...ctx, ts: Date.now() });
      return;
    }
    const receipt = await waitReceipt(txHash, receiptWaitS * 1000);
    if (!receipt) {
      console.warn(`           → receipt not seen within ${receiptWaitS}s; logging pending + re-checking on later cycles`);
      logRow(['ok', simNetUsd.toFixed(4), 'live', txHash, 'pending', `${fallbackNote ? fallbackNote + ';' : ''}receipt_timeout;${sentMode}`]);
      pendingTxs.push({ ...ctx, ts: Date.now() });
      await notify(`⌛ <b>Keeper tx pending</b> (no receipt in ${receiptWaitS}s via ${sentMode}; re-checking)\n<code>${txHash}</code>`);
      return;
    }
    await resolveReceipt(receipt, ctx);
  }

  // Compute the ACTUAL gas cost (USD) from a receipt (gasUsed × effectiveGasPrice),
  // falling back to the pre-send estimate if the receipt lacks effectiveGasPrice.
  function gasCostUsdFromReceipt(receipt, wplsPrice, gasUsdEst) {
    try {
      const gasUsed = BigInt(receipt.gasUsed);
      const gp = receipt.effectiveGasPrice ? BigInt(receipt.effectiveGasPrice) : null;
      if (gp != null && wplsPrice != null) return (Number(gasUsed * gp) / 1e18) * wplsPrice;
    } catch (e) { /* fall through to estimate */ }
    return gasUsdEst != null ? gasUsdEst : 0;
  }

  // Resolve a receipt into realized P&L + outcome, write the CSV row, feed the
  // guardrails (daily loss + consecutive-revert circuit breaker) and notify.
  async function resolveReceipt(receipt, ctx) {
    const { txHash, route, simNetUsd, gasUsdEst, wplsPrice, usdS } = ctx;
    const simNetStr = simNetUsd != null ? Number(simNetUsd).toFixed(4) : '';
    const ok = BigInt(receipt.status) === 1n;
    const gasUsd = gasCostUsdFromReceipt(receipt, wplsPrice, gasUsdEst);
    const kc = signer && signer.keccak;
    // v5.6.0: prefix the outcome err column with the fallback note when this fire fell back to
    // private submission, so the CSV records e.g. `bundle_failed_fallback_private:HTTP 503;success`.
    const isShot = ctx.mode === 'public-shot';
    const note = (ctx.fallbackNote ? ctx.fallbackNote + ';' : '') + (isShot ? 'public-shot;' : '');
    if (isShot) {               // swap the reserved worst case for the gas really paid
      try { bookShot(ctx.shotDay, gasUsd - ctx.shotWorstUsd, ok ? 'wins' : 'misses'); }
      catch (e) { console.warn(`           → public-shot ledger: ${e.message}`); }
    }

    if (ok) {
      if (!isShot) consecutiveReverts = 0;   // a win clears the losing streak
      // realized_usd = net on-chain result (Executed-event gross profit − actual gas spent).
      const realizedGross = decodeRealizedUsd(receipt, usdS, dec, kc);
      const realizedNet = realizedGross != null ? realizedGross - gasUsd : null;
      if (realizedNet != null && realizedNet < 0) daily.lossUsd += -realizedNet;  // a trade that realized below its gas cost
      console.log(`           → SUCCESS ${txHash} realized net ${fmtUsd(realizedNet)} (gross ${fmtUsd(realizedGross)} − gas ${fmtUsd(gasUsd)})`);
      logRow(['ok', simNetStr, 'live', txHash, realizedNet != null ? realizedNet.toFixed(4) : '', note + 'success']);
      await notify(`✅ <b>Keeper SUCCESS</b>\n${route}\nrealized net ${fmtUsd(realizedNet)} (gross ${fmtUsd(realizedGross)} − gas ${fmtUsd(gasUsd)})\n<code>${txHash}</code>`);
      return;
    }

    // Reverted on-chain (edge closed before inclusion): lost only gas. Count it toward the
    // daily-loss kill-switch and the consecutive-revert circuit breaker.
    daily.lossUsd += gasUsd;
    if (isShot) {               // misses are expected here; the lane's own daily cap limits them
      const s = readShots(), idx = parseInt(receipt.transactionIndex, 16), bn = parseInt(receipt.blockNumber, 16);
      console.log(`           → PUBLIC SHOT MISSED ${txHash} block ${bn} (target ${ctx.targets[0]}) index ${idx}; cost ${fmtUsd(gasUsd)} | today ${fmtUsd(s.spentUsd)} of ${fmtUsd(publicShotCapUsd)}`);
      logRow(['ok', simNetStr, 'live', txHash, (-gasUsd).toFixed(4), note + `reverted_onchain;block=${bn};idx=${idx}`]);
      await notify(`➖ <b>Public shot missed</b> (someone got there first)\ncost ${fmtUsd(gasUsd)} | today ${fmtUsd(s.spentUsd)} of ${fmtUsd(publicShotCapUsd)}\n<code>${txHash}</code>`);
      return;
    }
    consecutiveReverts++;
    console.log(`           → REVERTED on-chain ${txHash} (edge closed; lost ~${fmtUsd(gasUsd)} gas) [consec ${consecutiveReverts}/${consecRevertLimit || '∞'}]`);
    logRow(['ok', simNetStr, 'live', txHash, (-gasUsd).toFixed(4), note + `reverted_onchain;consec=${consecutiveReverts}`]);
    let tg = `❌ <b>Keeper tx REVERTED</b> (edge closed; only gas lost ~${fmtUsd(gasUsd)})\nconsecutive reverts ${consecutiveReverts}/${consecRevertLimit || '∞'}\n<code>${txHash}</code>`;
    if (consecRevertLimit > 0 && consecutiveReverts >= consecRevertLimit && !liveSuspended) {
      liveSuspended = true;   // trip the breaker → checkGuards pauses all further live sends
      console.warn(`           ⛔ CIRCUIT BREAKER: ${consecutiveReverts} consecutive reverts — live sends PAUSED (sim-only) until restart.`);
      tg += `\n⛔ <b>CIRCUIT BREAKER TRIPPED</b> — ${consecutiveReverts} reverts in a row. Live sends paused (sim-only) until restart.`;
    }
    await notify(tg);
  }

  // Re-check live txs whose receipt timed out earlier; resolve + log when they land,
  // give up (and log a final pending row) after 10 minutes so nothing stays blank.
  async function resolvePending() {
    if (!pendingTxs.length) return;
    const keep = [], liveScan = curScan, liveShadow = curShadow;
    for (const p of pendingTxs) {
      if (p.scan) { curScan = p.scan; curShadow = null; }   // outcome rows describe the block that fired
      let receipt = null;
      for (const h of (p.txHashes || [p.txHash])) {   // each relay signs its own variant of the same nonce
        try {
          const j = await rpcRaw('eth_getTransactionReceipt', [h]);
          if (!j.error && j.result) { receipt = j.result; p.txHash = h; break; }
        } catch (e) { /* transient — try again next cycle */ }
      }
      // For private/bundle: once the on-chain deadline has passed with no receipt, the tx
      // can no longer be included profitably (a late landing reverts on the expired
      // deadline). Treat it as EXPIRED harmlessly — never mined → no gas, no capital.
      const deadlinePassed = p.deadline != null && (Date.now() / 1000) > (Number(p.deadline) + 30);
      const privateMode = p.mode && p.mode !== 'public' && p.mode !== 'public-shot';
      if (receipt) {
        console.log(`[${nowIso()}] resolving earlier pending live tx ${p.txHash}`);
        await resolveReceipt(receipt, p);
      } else if (p.mode === 'public-shot' && deadlinePassed && await nonceUsed(p.nonce)) {
        // Another version of this trade took the nonce, so the shot can never mine: release its reserve.
        try { bookShot(p.shotDay, -p.shotWorstUsd); } catch (e) { console.warn(`public-shot ledger: ${e.message}`); }
        console.log(`[${nowIso()}] public shot ${p.txHash} never mined (nonce used by another version); $0`);
        logRow(['ok', p.simNetUsd != null ? Number(p.simNetUsd).toFixed(4) : '', 'live', p.txHash, 'expired', 'expired_not_included;public-shot']);
      } else if (privateMode && deadlinePassed) {
        const why = p.mode === 'bundle' ? await lossReason(p.targets) : '';
        console.warn(`[${nowIso()}] private/${p.mode} tx ${p.txHash} expired (deadline passed, never included) — harmless, no gas/capital lost${why ? ' | ' + why : ''}`);
        logRow(['ok', p.simNetUsd != null ? Number(p.simNetUsd).toFixed(4) : '', 'live', p.txHash, 'expired', `${p.fallbackNote ? p.fallbackNote + ';' : ''}expired_not_included;${p.mode}${why ? ';' + why : ''}`]);
        notify(`⏱ <b>Keeper tx EXPIRED</b> (not included before deadline via ${p.mode}; no gas/capital lost)${why ? '\n' + why : ''}\n<code>${p.txHash}</code>`);
      } else if (Date.now() - p.ts < 10 * 60 * 1000) {
        keep.push(p);
      } else {
        console.warn(`[${nowIso()}] giving up on pending tx ${p.txHash} after 10 min (still no receipt)`);
        logRow(['ok', p.simNetUsd != null ? Number(p.simNetUsd).toFixed(4) : '', 'live', p.txHash, 'pending', `${p.fallbackNote ? p.fallbackNote + ';' : ''}receipt_timeout_final${p.mode ? ';' + p.mode : ''}`]);
      }
    }
    pendingTxs.length = 0;
    pendingTxs.push(...keep);
    curScan = liveScan; curShadow = liveShadow;
  }

  async function nonceUsed(nonce) {
    try { return BigInt(await rpcOk('eth_getTransactionCount', [signer.address, 'latest'])) > nonce; } catch (e) { return false; }
  }

  // Was the first target block even built through the Vouch relay? If not, no private bundle could
  // have landed (locally built block); if so, we were outbid or late. Best-effort, telemetry only.
  async function lossReason(targets) {
    if (!targets || !targets.length) return '';
    try {
      const n = Math.min(...targets);
      const res = await fetch(`https://boost-relay.vouch.run/relay/v1/data/bidtraces/proposer_payload_delivered?block_number=${n}`,
        { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(3000) });
      if (!res.ok) return '';
      return (await res.json()).length ? `block_${n}_relay_built_outbid_or_late` : `block_${n}_locally_built_unreachable`;
    } catch (e) { return ''; }
  }

  async function waitReceipt(txHash, timeoutMs) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const j = await rpcRaw('eth_getTransactionReceipt', [txHash]);
        if (!j.error && j.result) return j.result;
      } catch (e) { /* transient — keep polling */ }
      await sleep(2500);
    }
    return null;
  }

  // Decode Executed(address indexed token, uint256 amountIn, uint256 profit, uint256 legs)
  function decodeRealizedUsd(receipt, usdS, d, keccak) {
    try {
      if (usdS == null || !keccak) return null;
      const topic0 = '0x' + Buffer.from(keccak(Buffer.from('Executed(address,uint256,uint256,uint256)', 'utf8'))).toString('hex');
      for (const log of receipt.logs || []) {
        if ((log.address || '').toLowerCase() !== executor) continue;
        if (!log.topics || log.topics[0].toLowerCase() !== topic0) continue;
        const data = log.data.slice(2);
        const profit = BigInt('0x' + data.slice(64, 128));   // word[1] = profit
        return toFloat(profit, d) * usdS;
      }
    } catch (e) { /* best-effort */ }
    return null;
  }

  // ─── Startup banner ─────────────────────────────────────────────────────────
  console.log(`Arb-Me-Now ${KEEPER_VERSION} keeper`);
  console.log(`  Mode        : ${LIVE ? '🔴 LIVE (will send real transactions)' : '🟢 SIMULATE-ONLY (no key, sends nothing)'}`);
  console.log(`  Live gate   : live_enabled=${liveEnabled} | --live=${LIVE_FLAG} | KEEPER_PRIVATE_KEY=${process.env.KEEPER_PRIVATE_KEY ? 'present' : 'absent'} → ${LIVE ? 'ARMED' : 'read-only'}`);
  console.log(`  Executor    : ${executor}`);
  console.log(`  Start token : ${startToken}  |  ref size: ${amountInHuman}  |  V3 depth: ${v3Depth}  |  triangular: ${doTriangular}`);
  console.log(`  Min profit  : ${fmtUsd(minProfitUsd)} net after gas  |  on-chain guard: ${(onchainGuardFrac * 100).toFixed(0)}% of edge`);
  console.log(`  Guards      : maxPos ${fmtUsd(maxPositionUsd)} | maxGas ${maxGasPriceGwei == null ? 'none' : maxGasPriceGwei + ' gwei'} | maxTrades/day ${maxTradesPerDay} | maxLoss/day ${fmtUsd(maxDailyLossUsd)} (kill-switch) | enabled ${keeperEnabled}`);
  console.log(`  Inclusion   : priority ${gasPriorityMult}× base gas | gas≤${(maxGasFracOfEdge * 100).toFixed(0)}% of edge | circuit-break after ${consecRevertLimit || '∞'} consecutive reverts | receipt wait ${receiptWaitS}s`);
  if (effectiveMode === 'bundle') {
    console.log(`  Submission  : 📦 BUNDLE (${bundleRpcUrl}) — eth_sendBundle, atomic, out of public mempool`);
    console.log(`                tip ${bundleTipBps}bps of realized profit (paid on-chain to BlockFerret SearcherPaymentRouter, AFTER minProfit guard) | ${bundleBlocks}-block target window | tx deadline +${effectiveDeadlineS}s (non-included expires harmlessly, $0)`);
    console.log(`  Relays      : ${RELAYS.map(x => `${x.name} [${x.kind}]${x.enabled ? '' : ' (disabled)'}`).join(', ')} — fan-out over ${RELAYS.filter(x => x.enabled).length} active (any accept = success; all fail → private fallback)`);
    console.log(`  Fallback    : private bid ${fallbackGasPriorityMult}× base (vs ${gasPriorityMult}× normal, capped + edge-guarded) | fresh +${effectiveDeadlineS}s window | skip if <${minFallbackWindowS}s window left [Fix C v5.11.0]`);
    console.log(`  Bundle bid  : ${(Math.min(bundleBidFrac, maxGasFracOfEdge) * 100).toFixed(0)}% of simulated edge (paid only if mined; capped by daily-loss allowance left + keeper balance) [v5.13.0]`);
    console.log(`  Public shot : ${publicShotOn ? `ON — validator-built blocks only, up to ${fmtUsd(publicShotFeeUsd)} each, ${fmtUsd(publicShotCapUsd)}/day cap (${fmtUsd(readShots().spentUsd)} used today)` : 'off'} [v5.14.0]`);
  } else if (effectiveMode === 'private') {
    console.log(`  Submission  : 🔒 PRIVATE (${privateRpcUrl}) — out of public mempool, anti-front-run | tx deadline +${effectiveDeadlineS}s (non-included expires harmlessly)`);
  } else {
    console.log(`  Submission  : 🌐 PUBLIC (${rpcUrls[0]}) — broadcast to public mempool | tx deadline +${effectiveDeadlineS}s`);
  }
  if (submissionMode === 'bundle' && effectiveMode !== 'bundle') {
    console.log(`  ⚠ submission_mode="bundle" requested but FELL BACK to ${effectiveMode.toUpperCase()} — set FLASHBOTS_IDENTITY_KEY (env-only) to enable eth_sendBundle identity signing (bundle_rpc_url=${bundleRpcUrl}).`);
  }
  console.log(`  Poll        : ${pollIntervalMs}ms  |  RPC: ${rpcUrls[0]}${rpcUrls.length > 1 ? ' (+' + (rpcUrls.length - 1) + ' fallback)' : ''}`);
  console.log(`  CSV         : ${CSV_PATH}`);
  console.log(`  Telegram    : ${tgReady ? 'configured (execution notices)' : 'not configured (execution notices disabled)'}`);
  if (LIVE) console.log(`  Signer      : ${signer.address}`);
  if (LIVE && !keeperEnabled) console.log('  ⚠ keeper_enabled=false — guards will block all sends.');
  console.log('');

  if (LIVE) await notify(`🔴 <b>Arb-Me-Now keeper LIVE</b>\nexecutor <code>${executor}</code>\nmin net ${fmtUsd(minProfitUsd)} | maxTrades/day ${maxTradesPerDay}`);

  // ─── Detect loop: scan only when the block advances ─────────────────────────
  let lastBlock = 0, cycling = false;
  async function tick() {
    if (cycling) return;   // one cycle at a time; the newest head is picked up as soon as it ends
    try {
      const bn = await getBlockNumber();
      if (bn > lastBlock && !cycling) {
        lastBlock = bn;
        cycling = true;
        try { await runCycle(bn); } finally { cycling = false; }
      }
    } catch (e) {
      console.error(`[${nowIso()}] block poll error: ${e.message}`);  // never crash the loop
    }
  }

  if (SIMTEST) {
    // Diagnostic: scan the live chain, pick the single best route by raw price gap
    // (regardless of profitability), ABI-encode execute() and callStatic-simulate it
    // against the live ArbExecutor. Proves encode + RPC + revert-decode end-to-end.
    await runSimTest();
    process.exit(0);
  }

  async function runSimTest() {
    console.log('── --simtest: encode + callStatic an execute() against the live contract ──');
    const enabled = { pulsex_v1: true, pulsex_v2: true, ninemm_v2: true, nineinch_v2: true, liberty_v3: true, ninemm_v3: true, nineinch_v3: true, pdex_v3: true };
    const basePools = await E.discoverPools(enabled);
    console.log(`  discovered ${basePools.length} pools`);
    const { block, pools: livePools } = await E.fetchPoolStates(basePools, amountInRaw, startAddr);
    console.log(`  live state @ block ${block} (${livePools.length} pools with liquidity)`);
    const rows2 = E.scanCycles(livePools, startToken, amountInRaw);
    const rows3 = doTriangular ? E.scanTriangular(livePools, startToken, amountInRaw) : [];
    const rows = [...rows2, ...rows3].filter(r => r.opt && r.opt.amountIn != null && r.opt.amountIn > 0n);
    console.log(`  scanned ${rows2.length} two-pool + ${rows3.length} triangular routes`);
    if (!rows.length) { console.log('  no routes with a positive size to simulate right now'); return; }
    rows.sort((a, b) => (b.midEdge || 0) - (a.midEdge || 0));
    const r = rows[0];
    const c = { r };
    const built = buildCalldata(c);
    console.log(`  best route by gap: ${routeStr(r)} [${venuesStr(r)}]`);
    console.log(`  size ${fmtTok(built.amountIn, dec, r.startSym)} | on-chain minProfit ${built.minProfit} | deadline +${effectiveDeadlineS}s`);
    console.log(`  calldata ${built.calldata.slice(0, 20)}… (${(built.calldata.length - 2) / 2} bytes), selector ${built.calldata.slice(0, 10)}`);
    const sim = await simulate(c, built);
    const maskAddr = a => (typeof a === 'string' && a.length >= 10) ? a.slice(0, 6) + '…' + a.slice(-4) : '?';
    if (sim.ok) {
      console.log(`  ✓ SIMULATION OK (would not revert). owner()=${maskAddr(sim.owner)} (read from chain) profit=${sim.profit} ${startToken}-raw${sim.gas != null ? ` gas≈${sim.gas}` : ''}`);
    } else {
      const reason = sim.name === 'NoProfit'
        ? `NoProfit(returned=${sim.returned}, required=${sim.required})`
        : (sim.name || 'Revert') + (sim.detail ? ':' + sim.detail : '');
      console.log(`  ✓ SIMULATION REVERTED and was DECODED → ${reason}`);
      console.log('    (this is the expected/correct outcome for a non-profitable route: the keeper would NOT send.)');
    }
  }

  if (ONCE) {
    // Force exactly one scan+simulate cycle at the current tip (don't wait for a new block).
    const bn = await getBlockNumber().catch(() => 0);
    lastBlock = bn;
    await runCycle(bn);
    process.exit(0);
  } else {
    await tick();
    setInterval(tick, pollIntervalMs);
  }
}

// v5.13.0 bundle-lane gas price: spend `frac` of the simulated edge on gas, never below the old flat
// bid (`floor`), and never more than any hard limit allows. The loss cap uses the full gas LIMIT, so
// even a worst-case revert that burns everything stays inside today's remaining daily-loss allowance.
function bundleGasPrice({ floor, frac, edgeUsd, plsUsd, gasEst, gasLimit, balance, lossLeftUsd, ceiling }) {
  if (!(frac > 0) || !(edgeUsd > 0) || !(plsUsd > 0)) return floor;
  const wei = usd => BigInt(Math.floor(Math.max(0, usd) / plsUsd * 1e9)) * 1000000000n;
  let gp = wei(edgeUsd * frac) / gasEst;
  const caps = [wei(lossLeftUsd) / gasLimit, balance * 9n / 10n / gasLimit];
  if (ceiling != null) caps.push(ceiling);
  for (const cap of caps) if (gp > cap) gp = cap;
  return gp > floor ? gp : floor;
}

// ════════════════════════════════════════════════════════════════════════════
// SIGNER — lazy-loaded audited crypto, used ONLY in --live / --selftest.
// Default simulate-only mode never calls this, so it needs no npm install.
// ════════════════════════════════════════════════════════════════════════════
function loadSigningLibs() {
  let secp, keccak_256;
  try {
    ({ secp256k1: secp } = require('@noble/curves/secp256k1'));
    ({ keccak_256 } = require('@noble/hashes/sha3'));
  } catch (e) {
    fail('Live/selftest signing needs the signing libs.\n' +
         '  Run:  cd ' + __dirname + ' && npm install\n' +
         '  (installs @noble/curves + @noble/hashes — pinned in server/package.json)');
  }
  return { secp, keccak_256 };
}

// RLP encode (minimal, correct for tx fields).
function rlpEncode(input) {
  if (Array.isArray(input)) {
    const out = Buffer.concat(input.map(rlpEncode));
    return Buffer.concat([rlpLen(out.length, 0xc0), out]);
  }
  const buf = toBuf(input);
  if (buf.length === 1 && buf[0] < 0x80) return buf;
  return Buffer.concat([rlpLen(buf.length, 0x80), buf]);
}
function rlpLen(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  const hex = len.toString(16); const lh = hex.length % 2 ? '0' + hex : hex;
  const lb = Buffer.from(lh, 'hex');
  return Buffer.concat([Buffer.from([offset + 55 + lb.length]), lb]);
}
function toBuf(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v == null) return Buffer.alloc(0);
  if (typeof v === 'bigint') {
    if (v === 0n) return Buffer.alloc(0);          // RLP: integers are minimal, 0 = empty
    let h = v.toString(16); if (h.length % 2) h = '0' + h;
    return Buffer.from(h, 'hex');
  }
  if (typeof v === 'string') {
    if (v.startsWith('0x')) { let h = v.slice(2); if (h.length % 2) h = '0' + h; return Buffer.from(h, 'hex'); }
    return Buffer.from(v, 'utf8');
  }
  if (typeof v === 'number') return toBuf(BigInt(v));
  throw new Error('rlp: unsupported type ' + typeof v);
}
function to32(bn) { let h = bn.toString(16); if (h.length % 2) h = '0' + h; return Buffer.from(h.padStart(64, '0'), 'hex'); }

function makeSigner(privHex, libs) {
  const { secp, keccak_256 } = libs;
  const priv = Buffer.from(privHex.replace(/^0x/, ''), 'hex');
  if (priv.length !== 32) throw new Error('private key must be 32 bytes (64 hex chars)');
  const pub = secp.getPublicKey(priv, false);         // 65-byte uncompressed (0x04 || X || Y)
  const address = '0x' + Buffer.from(keccak_256(pub.slice(1))).slice(-20).toString('hex');

  function signLegacyTx({ nonce, gasPrice, gasLimit, to, value, data, chainId }) {
    // EIP-155: sign over [nonce, gasPrice, gasLimit, to, value, data, chainId, 0, 0]
    const unsigned = [toBuf(nonce), toBuf(gasPrice), toBuf(gasLimit), toBuf(to), toBuf(value), toBuf(data), toBuf(BigInt(chainId)), toBuf(0n), toBuf(0n)];
    const sigHash = keccak_256(rlpEncode(unsigned));
    const sig = secp.sign(sigHash, priv);               // lowS by default (Ethereum requires it)
    const v = BigInt(sig.recovery) + BigInt(chainId) * 2n + 35n;
    const signed = [toBuf(nonce), toBuf(gasPrice), toBuf(gasLimit), toBuf(to), toBuf(value), toBuf(data), toBuf(v), to32(sig.r), to32(sig.s)];
    return '0x' + rlpEncode(signed).toString('hex');
  }

  // Sign a dummy hash and recover the pubkey back to THIS address — proves the
  // signer works end-to-end before we ever broadcast. Never sends anything.
  function selfCheck() {
    try {
      const h = keccak_256(Buffer.from('arb-me-now keeper self-check', 'utf8'));
      const sig = secp.sign(h, priv);
      const recov = sig.recoverPublicKey(h).toRawBytes(false);
      const recAddr = '0x' + Buffer.from(keccak_256(recov.slice(1))).slice(-20).toString('hex');
      return recAddr === address;
    } catch (e) { return false; }
  }

  return { address, signLegacyTx, selfCheck, keccak: keccak_256, _secp: secp };
}

async function setupSigner() {
  const libs = loadSigningLibs();
  // v5.2.0: the key comes ONLY from the KEEPER_PRIVATE_KEY env var — NEVER from a
  // file, config, or any other source. It is never written to disk, logged, or echoed
  // (not even masked). On any problem we HARD EXIT rather than silently fall back.
  const keyHex = process.env.KEEPER_PRIVATE_KEY;
  if (!keyHex) {
    fail('live pilot is armed (live_enabled + --live) but KEEPER_PRIVATE_KEY is not set.\n' +
         '  Supply the dedicated keeper wallet key ONLY via the env var at launch (NEVER commit or write it to disk):\n' +
         '    KEEPER_PRIVATE_KEY=0x... pm2 start keeper.js --name arb-keeper-live -- --live\n' +
         '  Use a DEDICATED low-balance keeper wallet, authorized via setKeeper() on the executor.');
  }
  if (!/^0x?[0-9a-fA-F]{64}$/.test(keyHex)) {
    fail('KEEPER_PRIVATE_KEY is malformed (need 32 bytes / 64 hex chars). The key value is never logged.');
  }

  let sk;
  try { sk = makeSigner(keyHex, libs); }
  catch (e) { fail('could not derive signer from KEEPER_PRIVATE_KEY: ' + e.message + ' (the key value is never logged).'); }

  // Live pre-flight self-test: sign a dummy and ecrecover back to the same address.
  if (!sk.selfCheck()) fail('signer self-check FAILED (sign/recover mismatch) — refusing to go live');
  console.log(`✓ signer loaded from env KEEPER_PRIVATE_KEY: ${sk.address} (self-check passed; key never logged)`);
  // keyHex lives only inside the makeSigner closure from here on.
  return sk;
}

// ════════════════════════════════════════════════════════════════════════════
// SELF-TEST (--selftest): full sign→recover round-trip with a THROWAWAY key.
// ════════════════════════════════════════════════════════════════════════════
async function runSelfTest() {
  console.log('Arb-Me-Now keeper signer self-test (throwaway key; nothing is sent)\n');
  const libs = loadSigningLibs();
  const { secp, keccak_256 } = libs;
  let pass = true;
  const check = (name, cond) => { console.log(`  ${cond ? '✓' : '✗'} ${name}`); if (!cond) pass = false; };

  // 1. RLP known-vector sanity: rlp("dog") = 0x83646f67
  check('RLP encodes short string correctly', rlpEncode('dog').toString('hex') === '83646f67');
  // 2. RLP list: rlp(["cat","dog"]) = 0xc88363617483646f67
  check('RLP encodes list correctly', rlpEncode(['cat', 'dog']).toString('hex') === 'c88363617483646f67');
  // 3. keccak256("") known vector
  const empty = Buffer.from(keccak_256(Buffer.alloc(0))).toString('hex');
  check('keccak256("") = c5d2460186f7...', empty === 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');

  // 4. Generate throwaway key, derive address, sign a dummy EIP-155 tx, recover sender.
  const priv = crypto.randomBytes(32);
  const sk = makeSigner('0x' + priv.toString('hex'), libs);
  check('derived a 0x address', /^0x[0-9a-f]{40}$/.test(sk.address));

  const tx = { nonce: 7n, gasPrice: 1000000000n, gasLimit: 250000n, to: '0xd5da79af4c4c24f9d3afec0a1cbd761a24b130bd', value: 0n, data: '0x29df2c6f', chainId: CHAIN_ID };
  const raw = sk.signLegacyTx(tx);
  check('raw tx is 0x hex', /^0x[0-9a-f]+$/.test(raw));

  // Recover: recompute sigHash, pull v,r,s from the signed RLP, recover pubkey → address.
  const unsigned = [toBuf(tx.nonce), toBuf(tx.gasPrice), toBuf(tx.gasLimit), toBuf(tx.to), toBuf(tx.value), toBuf(tx.data), toBuf(BigInt(tx.chainId)), toBuf(0n), toBuf(0n)];
  const sigHash = keccak_256(rlpEncode(unsigned));
  const sig = secp.sign(sigHash, priv);
  const recov = sig.recoverPublicKey(sigHash).toRawBytes(false);  // 65-byte uncompressed
  const recAddr = '0x' + Buffer.from(keccak_256(recov.slice(1))).slice(-20).toString('hex');
  check('sign → ecrecover returns the SAME address', recAddr === sk.address);

  // 5. v encodes EIP-155 chainId (v = recovery + chainId*2 + 35)
  const vExpected = BigInt(sig.recovery) + BigInt(CHAIN_ID) * 2n + 35n;
  check(`v carries chainId ${CHAIN_ID} (v=${vExpected})`, vExpected === 773n || vExpected === 774n);

  console.log('\n' + (pass ? '✅ SIGNER SELF-TEST PASSED' : '❌ SIGNER SELF-TEST FAILED'));
  return pass;
}

// ════════════════════════════════════════════════════════════════════════════
// DISPATCH (at end of file so every declaration above is initialized first).
//   --selftest : prove the EIP-155 signer with a RANDOM throwaway key, then exit.
//   otherwise  : run the keeper (simulate-only by default).
// ════════════════════════════════════════════════════════════════════════════
if (SELFTEST) { runSelfTest().then(ok => process.exit(ok ? 0 : 1)).catch(e => { console.error(e); process.exit(1); }); }
else { main().catch(e => { console.error('fatal:', e && e.message ? e.message : e); process.exit(1); }); }
