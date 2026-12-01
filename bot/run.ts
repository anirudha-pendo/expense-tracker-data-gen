// The usage bot's entry point — the thing GitHub Actions actually invokes.
//
// It does four things, in order:
//   1. Builds a session plan for the current UTC hour from the follow-the-sun
//      traffic curve (`buildPlan`, exported and browser-free, which is what
//      makes BOT_DRY_RUN possible).
//   2. Launches one Chromium and runs the plan through a hand-rolled
//      concurrency pool bounded by MAX_CONCURRENCY.
//   3. Drives each session in its own BrowserContext — a seeded returning
//      persona, or a brand-new visitor signing up through the real UI.
//   4. Prints a summary and exits 1 if the SESSION failure rate exceeds
//      MAX_FAILURE_RATE, or the ACTION failure rate exceeds
//      MAX_ACTION_FAILURE_RATE, or a non-empty plan completed no action at
//      all. The last two are what catch a run where every selector broke and
//      every session still "succeeded".
//
// Environment contract (Task 6's workflow depends on exactly these):
//   APP_URL       where the app is served (default http://localhost:5173)
//   HEADLESS      "false" to watch the run in a real window
//   BOT_NOW       ISO timestamp overriding the clock the plan is built from
//   BOT_SESSIONS  upper bound on the total session count; the show-up gate
//                 can plan fewer
//   BOT_DRY_RUN   "true" prints the plan and exits 0 without a browser
//
// Rules this file exists to enforce, each learned the hard way and none of
// them safe to "simplify" away:
//   - `preparePage` runs on every page before its first navigation.
//   - A failed action does NOT end the session: it is counted, the UI is
//     reset, and the walk continues. Session length is analytics data.
//   - `signOut` is terminal — everything else needs an authenticated session
//     — so it is held back until SIGN_OUT_MIN_WALK_FRACTION of the planned
//     walk is behind us.
//   - `showUpRate` is a probability GATE applied before the weighted draw,
//     once per persona per UTC day by default (SHOW_UP_GATE_PERIOD). As a
//     mere weight inside the draw it did nothing and retention ran flat.
//   - `clearFilters` logging `skipped:` is neither a failure nor a feature
//     use.
//   - A failed session never aborts the run, and its context is always
//     closed.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, errors, type Browser, type BrowserContext, type Page } from "playwright";
import {
  APP_URL,
  ASSISTANT_FOCUS_SHARE,
  ASSISTANT_TURNS_PER_RUN_MAX,
  FAILURE_DIR,
  HEADLESS,
  MAX_ACTION_FAILURE_RATE,
  MAX_CONCURRENCY,
  MAX_FAILURE_RATE,
  NAV_LANDMARK_TIMEOUT_MS,
  NEW_VISITOR_ABANDON_RATE,
  NEW_VISITOR_ACTIONS,
  NEW_VISITOR_ARCHETYPE,
  NEW_VISITOR_CURRENCY_CHANGE_RATE,
  NEW_VISITOR_FIRST_TRANSACTION_ABANDON_RATE,
  NEW_VISITOR_LOCALE_CHANGE_RATE,
  NEW_VISITOR_RATE,
  NEW_VISITOR_SHOW_PASSWORD_RATE,
  NEW_VISITOR_WALK_MAX,
  NEW_VISITOR_WALK_MIN,
  PENDO_READY_TIMEOUT_MS,
  REGION_CURVE,
  REGIONS,
  SCREENSHOT_TIMEOUT_MS,
  SEED_LANDMARK_TIMEOUT_MS,
  SESSION_TIMEOUT_MS,
  SHOW_UP_GATE_PERIOD,
  SHOW_UP_SHORTFALL,
  SIGN_OUT_MIN_WALK_FRACTION,
  USER_AGENTS,
  VIEWPORTS,
  makeRng,
  sessionsForHour,
  type Region,
  type Rng,
} from "./config";
import {
  ACTIONS,
  preparePage,
  resetUiState,
  selectOptionByText,
  think,
  type Action,
  type AssistantSessionLog,
  type SessionCtx,
} from "./actions";
import {
  INTENT_MIX,
  createAssistantPlanner,
  formatMatchRate,
  newVisitorPromptData,
  promptDataFromSeed,
  summarizeAssistant,
} from "./assistant-prompts";
import { ARCHETYPES, PERSONAS, buildSeedData, type ActionName, type Persona, type SeedData } from "./personas";
import { clearBrowserState, seedPersona } from "./seed";
import {
  buildNewVisitorIdentity,
  CURRENCY_OPTION_LABELS,
  LOCALE_OPTION_LABELS,
  PERSONA_PASSWORD,
  REGION_WORKSPACE_OPTIONS,
  WORKSPACE_NAME_TEMPLATES,
} from "./seed-data";

// =============================================================================
// Plan
// =============================================================================

export type SessionKind = "returning" | "new-visitor";

export interface PlannedSession {
  /** 1-based, stable for the life of the run. Used in logs, screenshot names and the summary. */
  index: number;
  region: Region;
  kind: SessionKind;
  /**
   * For a returning session this is one of the 40 fixed PERSONAS. For a
   * new-visitor session it is a synthetic identity with the same shape, so
   * the walk and every action can treat both kinds identically — the actions
   * read `displayName`, `archetype` and nothing else off it.
   */
  persona: Persona;
  /** Seeds this session's PRNG. Derived from the plan's clock and the slot index, so a session is reproducible on its own and unaffected by what order the pool happens to run it in. */
  seed: string;
}

export interface SessionPlan {
  now: Date;
  total: number;
  /**
   * Slots the traffic curve (or BOT_SESSIONS) asked for, before the show-up
   * gate. Reported alongside `perRegion` so the gate's effect is visible
   * rather than looking like the curve quietly changed.
   */
  requestedPerRegion: Record<Region, number>;
  /** Slots actually planned, after the show-up gate. Always <= `requestedPerRegion`. */
  perRegion: Record<Region, number>;
  sessions: PlannedSession[];
}

/**
 * The synthetic account id a new visitor's persona carries. Nothing reads it
 * — sign-up mints the app's real User and Workspace ids — but `Persona`
 * requires the field, and a recognisable value beats an empty string when it
 * turns up in a log.
 */
const NEW_VISITOR_ACCOUNT_ID = "acct-new-visitor";

/**
 * Splits `total` across `weights` by largest remainder, so the parts always
 * sum to exactly `total`. Used for BOT_SESSIONS, which has to be honoured
 * to the session while still landing in the regions the curve favours, and
 * for spreading a run's fixed new-visitor count across the regions.
 */
function apportion(total: number, weights: number[]): number[] {
  const sum = weights.reduce((acc, w) => acc + w, 0);
  if (sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const parts = exact.map((value) => Math.floor(value));
  let remaining = total - parts.reduce((acc, p) => acc + p, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder);
  for (const { index } of byRemainder) {
    if (remaining <= 0) break;
    parts[index] += 1;
    remaining -= 1;
  }
  return parts;
}

/**
 * A brand-new person: name, username and email, all generated from one name
 * draw (see `buildNewVisitorIdentity` in seed-data.ts).
 *
 * Nothing here guards against two sessions drawing the same identity, and
 * nothing needs to. Each session runs in its own `browser.newContext()` — an
 * isolated storage partition — and `signUpNewVisitor` clears that partition
 * before it starts, so the app's uniqueness check (a `by-username` /
 * `by-email` lookup against its own IndexedDB) only ever sees the one user
 * about to be created. Two identical usernames in two contexts never meet.
 *
 * That is what lets the identity come from the seeded PRNG at all. The old
 * code appended a base-36 wall-clock stamp precisely because it assumed a
 * shared database — and that stamp was the thing making these read as test
 * data and getting them discarded.
 */
function newVisitorPersona(rng: Rng, region: Region, index: number): Persona {
  const identity = buildNewVisitorIdentity(rng);
  return {
    id: `new-visitor-${index}`,
    username: identity.username,
    email: identity.email,
    password: PERSONA_PASSWORD,
    displayName: identity.displayName,
    accountId: NEW_VISITOR_ACCOUNT_ID,
    region,
    archetype: NEW_VISITOR_ARCHETYPE,
  };
}

/**
 * The show-up gate: does this persona turn up at all right now?
 *
 * An independent probability check, run BEFORE the weighted draw that fills a
 * slot — not a weight inside it. As a weight, `showUpRate` could not gate
 * anything: the draw had to fill every slot from a 12-15 persona regional
 * pool, so a `churning` persona with a stated 8% rate came out active on 36%
 * of days and the day-0 retention cohort ran flat for a month.
 *
 * See SHOW_UP_GATE_PERIOD for why the default rolls once per UTC day, off a
 * date-keyed seed rather than the plan's PRNG.
 */
function showsUp(persona: Persona, now: Date, planRng: Rng): boolean {
  const rate = ARCHETYPES[persona.archetype].showUpRate;
  if (SHOW_UP_GATE_PERIOD === "run") return planRng.chance(rate);
  return makeRng(`showup:${now.toISOString().slice(0, 10)}:${persona.id}`).chance(rate);
}

/**
 * Builds the whole run's session plan. Pure: no browser, no I/O, no clock of
 * its own — everything comes from `now` and the seeded PRNG, new-visitor
 * identities included. That is what lets BOT_DRY_RUN print exactly what a
 * real run would do.
 *
 * `totalOverride` is BOT_SESSIONS: a total, split across the regions in the
 * same proportion the hour's curve gives them. It is a CEILING, not an exact
 * count — the show-up gate below can leave a region short of personas, and
 * with SHOW_UP_SHORTFALL at its "plan-fewer" default those slots go unplanned.
 */
export function buildPlan(now: Date, totalOverride: number | null = null): SessionPlan {
  const rng = makeRng(`plan:${now.toISOString()}`);
  const hour = now.getUTCHours();

  const requestedPerRegion = {} as Record<Region, number>;
  if (totalOverride === null) {
    const curveCounts = sessionsForHour(now);
    for (const region of REGIONS) requestedPerRegion[region] = curveCounts[region];
  } else {
    const shares = apportion(
      totalOverride,
      REGIONS.map((region) => REGION_CURVE[region][hour]),
    );
    REGIONS.forEach((region, i) => {
      requestedPerRegion[region] = shares[i];
    });
  }

  // A fixed NEW_VISITOR_RATE share of the run's requested slots, not a coin
  // flip per slot. A per-slot draw let chance alone move the weekly sign-up
  // and Create Workspace counts; a set count ties them to planned traffic.
  // Counted from requested slots, before the show-up gate, because new
  // visitors never come from the gated persona pool.
  const newVisitorTotal = Math.round(
    REGIONS.reduce((acc, region) => acc + requestedPerRegion[region], 0) * NEW_VISITOR_RATE,
  );
  const newVisitorShares = apportion(
    newVisitorTotal,
    REGIONS.map((region) => requestedPerRegion[region]),
  );
  const newVisitorsPerRegion = {} as Record<Region, number>;
  REGIONS.forEach((region, i) => {
    newVisitorsPerRegion[region] = newVisitorShares[i];
  });

  const perRegion = {} as Record<Region, number>;
  const sessions: PlannedSession[] = [];

  for (const region of REGIONS) {
    // Only the personas who actually turned up are eligible for a slot. The
    // roll happens once per persona (see `showsUp`), never once per slot — a
    // per-slot roll would hand a `churning` persona eight chances in an
    // eight-slot hour and flatten the retention curve all over again.
    //
    // A persona is still never used twice in one run: it leaves `showingUp`
    // the moment it is drawn. A single visitor logging in twice in the same
    // minute from two browsers is not behaviour worth manufacturing.
    const showingUp = PERSONAS.filter(
      (persona) => persona.region === region && showsUp(persona, now, rng),
    );

    let planned = 0;
    for (let slot = 0; slot < requestedPerRegion[region]; slot++) {
      const index = sessions.length + 1;
      const seed = `session:${now.toISOString()}:${index}`;
      const isNewVisitorSlot = slot < newVisitorsPerRegion[region];
      if (isNewVisitorSlot || (showingUp.length === 0 && SHOW_UP_SHORTFALL === "new-visitor")) {
        sessions.push({
          index,
          region,
          kind: "new-visitor",
          persona: newVisitorPersona(rng, region, index),
          seed,
        });
        planned += 1;
        continue;
      }
      if (showingUp.length === 0) {
        // SHOW_UP_SHORTFALL === "plan-fewer": nobody left who showed up, so
        // this slot is simply not run. Fewer people turned up this hour.
        continue;
      }
      // Weighted among the survivors, so a power user is still likelier than
      // a casual one to be the member of the pool who actually gets the slot.
      const persona = rng.weighted(showingUp, (p) => ARCHETYPES[p.archetype].showUpRate);
      showingUp.splice(showingUp.indexOf(persona), 1);
      sessions.push({ index, region, kind: "returning", persona, seed });
      planned += 1;
    }
    perRegion[region] = planned;
  }

  return { now, total: sessions.length, requestedPerRegion, perRegion, sessions };
}

// =============================================================================
// Text formatting
// =============================================================================

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Column widths come from the content, so no layout number is ever hardcoded. */
function renderTable(headers: string[], rows: string[][]): string {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => row[column].length)),
  );
  const line = (cells: string[]): string =>
    cells.map((cell, column) => cell.padEnd(widths[column])).join("  ").trimEnd();
  return [line(headers), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function describeClock(now: Date): string {
  return `${now.toISOString()} (UTC hour ${now.getUTCHours()}, ${WEEKDAY_NAMES[now.getUTCDay()]})`;
}

function perRegionSummary(perRegion: Record<Region, number>): string {
  return REGIONS.map((region) => `${region} ${perRegion[region]}`).join(", ");
}

/** Total slots asked for across all regions, before the show-up gate. */
function requestedTotal(plan: SessionPlan): number {
  return REGIONS.reduce((acc, region) => acc + plan.requestedPerRegion[region], 0);
}

function formatPlan(plan: SessionPlan, totalOverride: number | null): string {
  const newVisitors = plan.sessions.filter((s) => s.kind === "new-visitor").length;
  const share = plan.total === 0 ? 0 : (newVisitors / plan.total) * 100;
  const requested = requestedTotal(plan);
  const lines = [
    "=== usage bot — DRY RUN (no browser launched) ===",
    `clock          ${describeClock(plan.now)}`,
    `app            ${APP_URL}`,
    `requested      ${requested} slot(s) — ${perRegionSummary(plan.requestedPerRegion)}`,
    `planned        ${plan.total} session(s) — ${perRegionSummary(plan.perRegion)}` +
      ` (${requested - plan.total} dropped by the show-up gate)`,
    `new visitors   ${newVisitors} (${share.toFixed(0)}% of planned, target ${(NEW_VISITOR_RATE * 100).toFixed(0)}%)`,
    `first entry    ${(NEW_VISITOR_FIRST_TRANSACTION_ABANDON_RATE * 100).toFixed(0)}% of new visitors abandon Add Transaction by script`,
    `count from     ${totalOverride === null ? "the traffic curve" : `BOT_SESSIONS=${totalOverride}`}`,
    `shortfall      SHOW_UP_SHORTFALL=${SHOW_UP_SHORTFALL}`,
    "",
  ];
  if (plan.total > 0) {
    lines.push(
      renderTable(
        ["#", "region", "kind", "persona", "archetype", "account"],
        plan.sessions.map((session) => [
          String(session.index),
          session.region,
          session.kind,
          session.persona.username,
          session.persona.archetype,
          session.persona.accountId,
        ]),
      ),
    );
  } else {
    lines.push("(nothing planned for this hour)");
  }
  return lines.join("\n");
}

/** Playwright errors run to dozens of lines; the first one carries the meaning. The full text goes in the failure sidecar. */
function firstLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.split("\n")[0].trim();
}

function fullError(err: unknown): string {
  if (err instanceof Error) return err.stack ?? `${err.name}: ${err.message}`;
  return String(err);
}

// =============================================================================
// Session execution
// =============================================================================

// Pendo's event beacon; its other /data/ calls (guide.json, segmentflag.json, recordingconf, rec) are config and replay traffic.
const PENDO_BEACON_PATH = "/data/ptm.gif/";

export type IdCheck = "match" | "mismatch";

export type PendoReading =
  | { status: "unchecked" }
  | { status: "not-ready" }
  | { status: "failed"; reason: string }
  | { status: "ready"; visitor: IdCheck; account: IdCheck };

export interface SessionPendo {
  reading: PendoReading;
  beacons: number;
}

export interface PendoIds {
  visitorId: string;
  accountId: string;
}

export function isPendoBeacon(url: string): boolean {
  const { hostname, pathname } = new URL(url);
  return hostname.includes("pendo") && pathname.includes(PENDO_BEACON_PATH);
}

/** A returning persona must carry its seeded ids; a new visitor's are minted by sign-up, so they only have to exist. */
export function comparePendoIds(actual: PendoIds, expected: PendoIds | null): { visitor: IdCheck; account: IdCheck } {
  const check = (value: string, wanted: string | undefined): IdCheck =>
    (wanted === undefined ? value.length > 0 : value === wanted) ? "match" : "mismatch";
  return { visitor: check(actual.visitorId, expected?.visitorId), account: check(actual.accountId, expected?.accountId) };
}

export function formatPendoReading(reading: PendoReading): string {
  if (reading.status === "ready") return `pendo: ready visitor=${reading.visitor} account=${reading.account}`;
  if (reading.status === "not-ready") return `pendo: not ready after ${PENDO_READY_TIMEOUT_MS}ms (data-quality warning)`;
  if (reading.status === "failed") return `pendo: check failed (${reading.reason}) (data-quality warning)`;
  return "pendo: not checked";
}

export function formatBeaconLine(beacons: number, actions: number): string {
  if (beacons === 0 && actions > 0) return `pendo: 0 beacons (data-quality warning: ${actions} action(s) ran)`;
  return `pendo: ${beacons} beacons`;
}

export function formatPendoBlock(sessions: readonly SessionPendo[]): string[] {
  const ready = sessions.filter((s) => s.reading.status === "ready").length;
  const mismatched = sessions.filter((s) => s.reading.status === "ready" && (s.reading.visitor === "mismatch" || s.reading.account === "mismatch")).length;
  const beacons = sessions.reduce((acc, s) => acc + s.beacons, 0);
  const silent = sessions.filter((s) => s.beacons === 0).length;
  return [
    "",
    `pendo ready       ${ready}/${sessions.length} session(s), ${mismatched} with an id mismatch`,
    `pendo beacons     ${beacons} total, ${silent} session(s) with none`,
  ];
}

/** The bot's only Pendo contact: wait for the agent, then read two getters. Nothing is sent or changed. */
async function readPendoState(page: Page): Promise<PendoIds | "not-ready"> {
  try {
    await page.waitForFunction(() => (window as PendoWindow).pendo?.isReady?.() === true, undefined, { timeout: PENDO_READY_TIMEOUT_MS });
  } catch (err) {
    if (err instanceof errors.TimeoutError) return "not-ready";
    throw err;
  }
  return page.evaluate(() => {
    const agent = (window as PendoWindow).pendo;
    const visitorId = agent?.getVisitorId?.();
    const accountId = agent?.getAccountId?.();
    return { visitorId: typeof visitorId === "string" ? visitorId : "", accountId: typeof accountId === "string" ? accountId : "" };
  });
}

/** Read-only getters the Pendo agent exposes; `src/global.d.ts` types only the write API. */
type PendoWindow = Window & {
  pendo?: { isReady?: () => boolean; getVisitorId?: () => unknown; getAccountId?: () => unknown };
};

/** Never throws: a Pendo problem is a data-quality warning and must not fail the session or the run. */
export async function checkPendo(read: () => Promise<PendoIds | "not-ready">, seed: SeedData | null, log: (msg: string) => void): Promise<PendoReading> {
  let reading: PendoReading;
  try {
    const state = await read();
    reading =
      state === "not-ready"
        ? { status: "not-ready" }
        : { status: "ready", ...comparePendoIds(state, seed === null ? null : { visitorId: seed.user.id, accountId: seed.workspace.id }) };
  } catch (err) {
    reading = { status: "failed", reason: firstLine(err) };
  }
  log(formatPendoReading(reading));
  return reading;
}

interface SessionCounters {
  /** Actions that ran to completion. An abandoned dialog counts (the drop-off is the data); a `skipped:` no-op does not. */
  actions: number;
  abandonments: number;
  skips: number;
  /** Actions that threw. The session survives them — see the header comment. */
  actionFailures: number;
}

interface SessionOutcome {
  planned: PlannedSession;
  ok: boolean;
  counters: SessionCounters;
  durationMs: number;
  error: string | null;
  url: string | null;
  screenshot: string | null;
  assistant: AssistantSessionLog;
  pendo: SessionPendo;
}

/**
 * The session's log sink. It doubles as the abandonment/skip counter: the
 * actions already emit `abandoned:<name>` and `skipped:<name>` lines, so
 * counting here means the orchestrator never has to duplicate an action's
 * own knowledge of whether it went through.
 */
function makeSessionLogger(planned: PlannedSession, counters: SessionCounters): (msg: string) => void {
  const tag = `[#${String(planned.index).padStart(2, "0")} ${planned.region} ${planned.persona.username}]`;
  return (msg: string): void => {
    if (msg.startsWith("abandoned:")) counters.abandonments += 1;
    else if (msg.startsWith("skipped:")) counters.skips += 1;
    console.log(`${tag} ${msg}`);
  };
}

function actionByName(name: ActionName): Action {
  const action = ACTIONS.find((candidate) => candidate.name === name);
  if (action === undefined) throw new Error(`no action is registered under the name "${name}"`);
  return action;
}

/** Resolved once: the subset of ACTIONS a workspace with no data can actually perform. */
const NEW_VISITOR_ACTION_POOL: Action[] = NEW_VISITOR_ACTIONS.map(actionByName);

/**
 * Runs one action and books the result. Never throws: a thrown action is
 * counted, the page is cleared of whatever overlay the throw left open, and
 * the caller carries on with the next step.
 */
async function runStep(
  page: Page,
  ctx: SessionCtx,
  counters: SessionCounters,
  action: Action,
): Promise<void> {
  const skipsBefore = counters.skips;
  try {
    await action.run(page, ctx);
    if (counters.skips === skipsBefore) counters.actions += 1;
  } catch (err) {
    counters.actionFailures += 1;
    ctx.log(`failed:${action.name} — ${firstLine(err)}`);
    // Safe in a catch by contract: resetUiState never throws.
    await resetUiState(page, ctx.log);
  }
}

/** Weighted-picks and runs `steps` actions from `pool`, stopping early at signOut. */
async function driveWalk(
  page: Page,
  ctx: SessionCtx,
  counters: SessionCounters,
  pool: Action[],
  steps: number,
): Promise<void> {
  // `signOut` is terminal, so drawing it early does not just add an action —
  // it deletes the rest of the walk. Holding it back until most of the planned
  // length is behind us keeps sign-outs happening (they are real behaviour and
  // real analytics data) while stopping a 25-step power session from ending at
  // step 2. See SIGN_OUT_MIN_WALK_FRACTION.
  const signOutFromStep = Math.floor(steps * SIGN_OUT_MIN_WALK_FRACTION);
  for (let step = 0; step < steps; step++) {
    const signOutAllowed = step >= signOutFromStep;
    const available = pool.filter(
      (action) =>
        action.weight(ctx) > 0 && (signOutAllowed || action.name !== "signOut"),
    );
    if (available.length === 0) {
      ctx.log("walk ended: no action is available to this persona");
      return;
    }
    const action = ctx.rng.weighted(available, (candidate) => candidate.weight(ctx));
    await runStep(page, ctx, counters, action);
    if (action.name === "signOut") {
      // Terminal whether or not it succeeded: every other action needs an
      // authenticated session, and a signOut that threw halfway may well
      // have signed out anyway.
      ctx.log("walk ended: signOut is terminal");
      return;
    }
  }
}

/**
 * The new-visitor path: wipe the browser, land on the app as a stranger, and
 * go through the real sign-up and workspace-setup forms. No seeding, no
 * shortcuts — a genuine first-time funnel is the whole point of these
 * sessions.
 */
async function signUpNewVisitor(page: Page, ctx: SessionCtx): Promise<void> {
  const { persona } = ctx;

  // clearBrowserState wipes storage but leaves the already-loaded page holding
  // the app's stale in-memory state, so a navigation has to follow it before
  // anything gets driven.
  await clearBrowserState(page);
  await page.goto(APP_URL);

  // Unauthenticated, so the app's route guard bounces us to /sign-in.
  const signInButton = page.getByRole("button", { name: "Sign in", exact: true });
  await signInButton.waitFor({ state: "visible", timeout: NAV_LANDMARK_TIMEOUT_MS });
  await think(page, ctx);

  // The real link, not a URL push — the sign-in -> sign-up hop is part of the
  // funnel this session exists to record.
  await page.getByRole("link", { name: "Create one", exact: true }).click();
  const createAccount = page.getByRole("button", { name: "Create account", exact: true });
  await createAccount.waitFor({ state: "visible", timeout: NAV_LANDMARK_TIMEOUT_MS });
  await think(page, ctx);

  await page.locator("#displayName").fill(persona.displayName);
  await page.locator("#username").fill(persona.username);
  await page.locator("#email").fill(persona.email);
  await page.locator("#password").fill(persona.password);
  if (ctx.rng.chance(NEW_VISITOR_SHOW_PASSWORD_RATE)) {
    await page.getByRole("button", { name: "Show password", exact: true }).click();
  }
  await page.locator("#confirmPassword").fill(persona.password);
  await createAccount.click();

  // A successful sign-up always lands on /setup-workspace.
  const createWorkspace = page.getByRole("button", { name: "Create Workspace", exact: true });
  await createWorkspace.waitFor({ state: "visible", timeout: NAV_LANDMARK_TIMEOUT_MS });
  await think(page, ctx);

  const workspaceName = ctx.rng
    .pick(WORKSPACE_NAME_TEMPLATES)
    .replace("{name}", persona.displayName.split(" ")[0]);
  await page.locator("#workspace-name").fill(workspaceName);

  // Region-plausible money settings, picked from the app's own option lists.
  // Both selects already hold a valid default (USD / English (US)), so these
  // are extra interaction rather than a requirement for the form to submit.
  const money = ctx.rng.pick(REGION_WORKSPACE_OPTIONS[persona.region]);
  if (ctx.rng.chance(NEW_VISITOR_CURRENCY_CHANGE_RATE)) {
    await selectOptionByText(page, page.locator("#currency"), labelFor(CURRENCY_OPTION_LABELS, money.currency, "currency"));
  }
  if (ctx.rng.chance(NEW_VISITOR_LOCALE_CHANGE_RATE)) {
    await selectOptionByText(page, page.locator("#locale"), labelFor(LOCALE_OPTION_LABELS, money.locale, "locale"));
  }

  await createWorkspace.click();

  // Workspace creation redirects to the dashboard; wait for its data, not
  // just its heading (AppLayout paints the heading over skeletons).
  await page.getByRole("heading", { name: "Dashboard", level: 1 }).waitFor({ timeout: SEED_LANDMARK_TIMEOUT_MS });
  await page.getByText("Income", { exact: true }).first().waitFor({ timeout: SEED_LANDMARK_TIMEOUT_MS });
  ctx.log(`signed up as ${persona.username} <${persona.email}> and created "${workspaceName}"`);
  await think(page, ctx);
}

function labelFor(labels: Record<string, string>, code: string, what: string): string {
  const label = labels[code];
  if (label === undefined) throw new Error(`no ${what} option label is mapped for "${code}"`);
  return label;
}

async function driveSession(
  page: Page,
  planned: PlannedSession,
  ctx: SessionCtx,
  counters: SessionCounters,
  seed: SeedData | null,
  pendo: SessionPendo,
): Promise<void> {
  if (seed !== null) {
    // Writes the persona's history straight into IndexedDB and comes back on
    // a rendered dashboard, so the analytics agent sees a returning user.
    await seedPersona(page, planned.persona, seed);
    pendo.reading = await checkPendo(() => readPendoState(page), seed, ctx.log);
    const archetype = ARCHETYPES[planned.persona.archetype];
    const steps = ctx.rng.int(archetype.sessionLengthMin, archetype.sessionLengthMax);
    ctx.log(`walking ${steps} step(s)`);
    await driveWalk(page, ctx, counters, ACTIONS, steps);
    return;
  }

  await signUpNewVisitor(page, ctx);
  pendo.reading = await checkPendo(() => readPendoState(page), null, ctx.log);
  // First act of a fresh account is to put something in it. That is what a
  // real first session looks like, and it leaves the remaining steps a
  // workspace with data rather than an empty one. Its abandon chance is the
  // funnel's scripted baseline — see NEW_VISITOR_FIRST_TRANSACTION_ABANDON_RATE.
  // The copy shares rng, log and assistant state; only the rate differs.
  await runStep(
    page,
    { ...ctx, abandonRate: NEW_VISITOR_FIRST_TRANSACTION_ABANDON_RATE },
    counters,
    actionByName("addTransaction"),
  );
  const steps = ctx.rng.int(NEW_VISITOR_WALK_MIN, NEW_VISITOR_WALK_MAX);
  ctx.log(`walking ${steps} step(s) as a new visitor`);
  await driveWalk(page, ctx, counters, NEW_VISITOR_ACTION_POOL, Math.max(0, steps - 1));
}

/** Rejects with `message` if `work` has not settled inside `ms`. */
async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function captureFailure(
  page: Page,
  planned: PlannedSession,
  failureDir: string,
  err: unknown,
  log: (msg: string) => void,
): Promise<string | null> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeName = planned.persona.username.replace(/[^A-Za-z0-9_-]/g, "_");
  const base = path.join(failureDir, `${stamp}-s${planned.index}-${planned.region}-${safeName}`);
  try {
    await mkdir(failureDir, { recursive: true });
    // The note is written first: it cannot fail for the same reason the
    // screenshot might (a page that stopped answering), so a hung page still
    // leaves the URL and the error behind.
    await writeFile(
      `${base}.txt`,
      [
        `session   #${planned.index} (${planned.kind})`,
        `region    ${planned.region}`,
        `persona   ${planned.persona.username} (${planned.persona.archetype})`,
        `url       ${page.url()}`,
        `seed      ${planned.seed}`,
        "",
        fullError(err),
        "",
      ].join("\n"),
      "utf8",
    );
    await page.screenshot({ path: `${base}.png`, fullPage: true, timeout: SCREENSHOT_TIMEOUT_MS });
    return `${base}.png`;
  } catch (captureErr) {
    log(`could not capture the failure (${firstLine(captureErr)})`);
    return null;
  }
}

/**
 * One session, start to finish. Never throws: whatever goes wrong is recorded
 * in the outcome and the run carries on, and the context is closed on every
 * path including the ones that fail before a page exists.
 */
async function runOneSession(
  browser: Browser,
  planned: PlannedSession,
  planNow: Date,
  failureDir: string,
): Promise<SessionOutcome> {
  const startedAt = Date.now();
  // One instant for the seed, the prompts' "today" and the browser clock, so "yesterday" means the same day to all three.
  const sessionNow = new Date();
  const seed = planned.kind === "returning" ? buildSeedData(planned.persona, sessionNow) : null;
  const counters: SessionCounters = { actions: 0, abandonments: 0, skips: 0, actionFailures: 0 };
  const rng = makeRng(planned.seed);
  const viewport = rng.pick(VIEWPORTS);
  const userAgent = rng.pick(USER_AGENTS);
  const log = makeSessionLogger(planned, counters);
  const ctx: SessionCtx = {
    persona: planned.persona,
    rng,
    // A new visitor uses its own dedicated abandon rate rather than the
    // explorer archetype it otherwise borrows action weights from — see
    // NEW_VISITOR_ABANDON_RATE's comment in config.ts.
    abandonRate:
      planned.kind === "new-visitor"
        ? NEW_VISITOR_ABANDON_RATE
        : ARCHETYPES[planned.persona.archetype].abandonRate,
    log,
    assistantOff: false,
    assistant: createAssistantPlanner({
      sessionSeed: planned.seed,
      styleKey: seed === null ? planned.seed : planned.persona.id,
      archetype: planned.persona.archetype,
      mix: INTENT_MIX[planned.persona.archetype],
      data: seed === null ? newVisitorPromptData(sessionNow) : promptDataFromSeed(seed, sessionNow),
      planNow,
      focusShare: ASSISTANT_FOCUS_SHARE,
    }),
    assistantLog: { turns: [], capSkips: 0, capReached: false },
  };
  const pendo: SessionPendo = { reading: { status: "unchecked" }, beacons: 0 };

  let context: BrowserContext | null = null;
  let page: Page | null = null;
  let error: string | null = null;
  let url: string | null = null;
  let screenshot: string | null = null;

  try {
    context = await browser.newContext({ viewport, userAgent });
    page = await context.newPage();
    // Passive: counts what the page sends, never changes or blocks it.
    page.on("request", (request) => {
      if (isPendoBeacon(request.url())) pendo.beacons += 1;
    });
    // MUST come before the first navigation: it installs the no-op `__name`
    // polyfill without which every page.evaluate in the bot (seeding
    // included) dies with `ReferenceError: __name is not defined`.
    await preparePage(page);
    log(`start ${planned.kind} as ${planned.persona.archetype} at ${viewport.width}x${viewport.height}`);
    await withTimeout(
      driveSession(page, planned, ctx, counters, seed, pendo),
      SESSION_TIMEOUT_MS,
      `session exceeded SESSION_TIMEOUT_MS (${SESSION_TIMEOUT_MS}ms)`,
    );
    log(
      `done — ${counters.actions} action(s), ${counters.abandonments} abandoned, ` +
        `${counters.skips} skipped, ${counters.actionFailures} action failure(s)`,
    );
  } catch (err) {
    error = firstLine(err);
    log(`FAILED — ${error}`);
    if (page !== null) {
      url = page.url();
      screenshot = await captureFailure(page, planned, failureDir, err, log);
    }
  } finally {
    log(formatBeaconLine(pendo.beacons, counters.actions));
    if (context !== null) {
      try {
        await context.close();
      } catch (closeErr) {
        log(`could not close the browser context (${firstLine(closeErr)})`);
      }
    }
  }

  return {
    planned,
    ok: error === null,
    counters,
    durationMs: Date.now() - startedAt,
    error,
    url,
    screenshot,
    assistant: ctx.assistantLog,
    pendo,
  };
}

/**
 * MAX_CONCURRENCY worker promises pulling from one shared index. Claiming an
 * index needs no lock: Node runs this on a single thread and there is no
 * `await` between reading `next` and incrementing it.
 */
async function runPool(
  browser: Browser,
  plan: SessionPlan,
  failureDir: string,
): Promise<SessionOutcome[]> {
  const outcomes = new Array<SessionOutcome>(plan.sessions.length);
  let next = 0;
  const workerCount = Math.min(MAX_CONCURRENCY, plan.sessions.length);
  const workers: Promise<void>[] = [];
  for (let worker = 0; worker < workerCount; worker++) {
    workers.push(
      (async () => {
        for (;;) {
          const index = next;
          next += 1;
          if (index >= plan.sessions.length) return;
          const planned = plan.sessions[index];
          try {
            outcomes[index] = await runOneSession(browser, planned, plan.now, failureDir);
          } catch (err) {
            // runOneSession is written not to throw. This is the belt to that
            // braces: one session must never be able to take the run down,
            // and an unrecorded slot would leave a hole in `outcomes`.
            console.log(`[#${planned.index}] orchestrator error — ${firstLine(err)}`);
            outcomes[index] = {
              planned,
              ok: false,
              counters: { actions: 0, abandonments: 0, skips: 0, actionFailures: 0 },
              durationMs: 0,
              error: firstLine(err),
              url: null,
              screenshot: null,
              assistant: { turns: [], capSkips: 0, capReached: false },
              pendo: { reading: { status: "unchecked" }, beacons: 0 },
            };
          }
        }
      })(),
    );
  }
  await Promise.all(workers);
  return outcomes;
}

// =============================================================================
// Summary
// =============================================================================

/** The run summary's assistant block: totals, the in-scope match rate, then one row per intent used. */
export function formatAssistantBlock(logs: readonly AssistantSessionLog[]): string[] {
  const summary = summarizeAssistant(
    logs.flatMap((log) => log.turns),
    logs.reduce((acc, log) => acc + log.capSkips, 0),
  );
  const lines = [
    "",
    `assistant turns   ${summary.turns} (${summary.unavailable} unavailable, ${summary.errors} error, ${summary.capSkips} action(s) cut by the run turn cap)`,
    `run turn cap      ${logs.some((log) => log.capReached) ? "reached" : "not reached"} (${ASSISTANT_TURNS_PER_RUN_MAX})`,
    `in-scope match    ${formatMatchRate(summary.inScopeMatch, summary.inScopeJudged)}`,
  ];
  if (summary.rows.length > 0) {
    lines.push(
      "",
      renderTable(
        ["intent", "turns", "match", "miss", "overreach", "unavailable", "error"],
        summary.rows.map((row) => [
          row.intent,
          String(row.turns),
          String(row.match),
          String(row.miss),
          String(row.overreach),
          String(row.unavailable),
          String(row.error),
        ]),
      ),
    );
  }
  return lines;
}

function printSummary(plan: SessionPlan, outcomes: SessionOutcome[], wallClockMs: number): void {
  const succeeded = outcomes.filter((outcome) => outcome.ok).length;
  const failed = outcomes.length - succeeded;
  const sum = (pick: (counters: SessionCounters) => number): number =>
    outcomes.reduce((acc, outcome) => acc + pick(outcome.counters), 0);

  const regionRows = REGIONS.map((region) => {
    const forRegion = outcomes.filter((outcome) => outcome.planned.region === region);
    return [
      region,
      String(plan.perRegion[region]),
      String(forRegion.filter((outcome) => outcome.ok).length),
      String(forRegion.filter((outcome) => !outcome.ok).length),
      String(forRegion.filter((outcome) => outcome.planned.kind === "new-visitor").length),
      String(forRegion.reduce((acc, outcome) => acc + outcome.counters.actions, 0)),
      String(forRegion.reduce((acc, outcome) => acc + outcome.counters.abandonments, 0)),
      String(forRegion.reduce((acc, outcome) => acc + outcome.counters.actionFailures, 0)),
    ];
  });

  const lines = [
    "",
    "=== usage bot — run summary ===",
    `clock             ${describeClock(plan.now)}`,
    `app               ${APP_URL}`,
    `requested         ${requestedTotal(plan)} — ${perRegionSummary(plan.requestedPerRegion)}`,
    `planned           ${plan.total} — ${perRegionSummary(plan.perRegion)}`,
    `succeeded         ${succeeded}`,
    `failed            ${failed}`,
    `actions performed ${sum((c) => c.actions)}`,
    `abandonments      ${sum((c) => c.abandonments)}`,
    `skipped no-ops    ${sum((c) => c.skips)}`,
    `action failures   ${sum((c) => c.actionFailures)}`,
    `duration          ${formatDuration(wallClockMs)}`,
    "",
    renderTable(
      ["region", "planned", "ok", "failed", "new", "actions", "abandons", "actionFails"],
      regionRows,
    ),
    ...formatAssistantBlock(outcomes.map((outcome) => outcome.assistant)),
    ...formatPendoBlock(outcomes.map((outcome) => outcome.pendo)),
  ];

  const failures = outcomes.filter((outcome) => !outcome.ok);
  if (failures.length > 0) {
    lines.push("", "failed sessions:");
    for (const failure of failures) {
      lines.push(
        `  #${failure.planned.index} ${failure.planned.region} ${failure.planned.persona.username} (${failure.planned.kind})`,
        `    url        ${failure.url ?? "(no page)"}`,
        `    error      ${failure.error ?? "(none)"}`,
        `    screenshot ${failure.screenshot ?? "(not captured)"}`,
      );
    }
  }

  console.log(lines.join("\n"));
}

// =============================================================================
// Environment
// =============================================================================

function readNow(): Date {
  const raw = process.env.BOT_NOW;
  if (raw === undefined || raw === "") return new Date();
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`BOT_NOW is not a valid ISO timestamp: "${raw}"`);
  }
  return parsed;
}

function readSessionsOverride(): number | null {
  const raw = process.env.BOT_SESSIONS;
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`BOT_SESSIONS must be a non-negative whole number, got "${raw}"`);
  }
  return parsed;
}

// FAILURE_DIR is resolved against this file's own directory, never
// process.cwd(): the workflow uploads `bot/failures/` as its artifact, and a
// run started from the repo root would otherwise scatter screenshots there.
const BOT_DIR = path.dirname(fileURLToPath(import.meta.url));

// =============================================================================
// Entry point
// =============================================================================

/**
 * Refuses to start on an APP_URL that is not a usable http(s) address.
 *
 * Without this, a misconfigured URL is discovered once per session, deep
 * inside Playwright, as up to eighteen near-identical navigation errors and a
 * failure-rate exit. Checking it once up front costs nothing and says exactly
 * what is wrong. Note that an UNSET `vars.APP_URL` arrives as "" and is
 * handled in config.ts by falling back to localhost — this catches the other
 * case, a value that is set but wrong.
 */
function assertAppUrlUsable(): void {
  let parsed: URL;
  try {
    parsed = new URL(APP_URL);
  } catch {
    throw new Error(
      `APP_URL is not a valid URL: "${APP_URL}". Set the APP_URL repository variable (or the APP_URL environment variable) to the full address of the deployed app, e.g. https://example.vercel.app`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `APP_URL must be an http(s) URL, got "${APP_URL}" (protocol "${parsed.protocol}")`,
    );
  }
}

async function main(): Promise<number> {
  assertAppUrlUsable();
  const now = readNow();
  const totalOverride = readSessionsOverride();
  const plan = buildPlan(now, totalOverride);

  if (process.env.BOT_DRY_RUN === "true") {
    console.log(formatPlan(plan, totalOverride));
    return 0;
  }

  if (plan.total === 0) {
    console.log(
      `=== usage bot ===\nclock ${describeClock(now)}\nNo sessions planned for this hour (requested ${requestedTotal(plan)}) — nothing to do.`,
    );
    // An empty plan is a successful run, not a 0/0 failure.
    return 0;
  }

  console.log(
    [
      "=== usage bot ===",
      `clock       ${describeClock(now)}`,
      `app         ${APP_URL}`,
      `requested   ${requestedTotal(plan)} — ${perRegionSummary(plan.requestedPerRegion)}`,
      `planned     ${plan.total} — ${perRegionSummary(plan.perRegion)}`,
      `concurrency ${Math.min(MAX_CONCURRENCY, plan.total)}`,
      `headless    ${HEADLESS}`,
      "",
    ].join("\n"),
  );

  const failureDir = path.resolve(BOT_DIR, FAILURE_DIR);
  const startedAt = Date.now();
  const browser = await chromium.launch({ headless: HEADLESS });
  let outcomes: SessionOutcome[];
  try {
    outcomes = await runPool(browser, plan, failureDir);
  } finally {
    await browser.close();
  }

  printSummary(plan, outcomes, Date.now() - startedAt);

  const failed = outcomes.filter((outcome) => !outcome.ok).length;
  const failureRate = failed / plan.total;
  if (failureRate > MAX_FAILURE_RATE) {
    console.log(
      `\nfailure rate ${(failureRate * 100).toFixed(0)}% exceeds MAX_FAILURE_RATE ${(MAX_FAILURE_RATE * 100).toFixed(0)}% — exiting 1`,
    );
    return 1;
  }

  // The session failure rate above cannot see a run in which every session
  // seeded fine, walked its steps, failed every single action and reported
  // success — which is exactly what an app redesign that broke the selectors
  // would produce. These two checks are the ones that say "the bot has stopped
  // producing data".
  const totals = outcomes.reduce(
    (acc, outcome) => ({
      actions: acc.actions + outcome.counters.actions,
      skips: acc.skips + outcome.counters.skips,
      actionFailures: acc.actionFailures + outcome.counters.actionFailures,
    }),
    { actions: 0, skips: 0, actionFailures: 0 },
  );
  const attempted = totals.actions + totals.skips + totals.actionFailures;
  if (totals.actions === 0) {
    console.log(
      `\n${plan.total} session(s) ran and not one action completed — the bot is producing no data, exiting 1`,
    );
    return 1;
  }
  const actionFailureRate = attempted === 0 ? 0 : totals.actionFailures / attempted;
  if (actionFailureRate > MAX_ACTION_FAILURE_RATE) {
    console.log(
      `\naction failure rate ${(actionFailureRate * 100).toFixed(0)}% ` +
        `(${totals.actionFailures} of ${attempted} attempted) exceeds MAX_ACTION_FAILURE_RATE ` +
        `${(MAX_ACTION_FAILURE_RATE * 100).toFixed(0)}% — exiting 1`,
    );
    return 1;
  }
  return 0;
}

// Only run when this file IS the process entry point. Importing it (the
// exported `buildPlan` is browser-free and worth reusing) must not launch
// Chromium and drive a full run as a side effect of the import.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      console.error(`usage bot could not run: ${firstLine(err)}`);
      console.error(fullError(err));
      process.exitCode = 1;
    });
}
