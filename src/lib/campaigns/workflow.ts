import { randomUUID } from 'node:crypto';
import { PLAYBOOK_VERSION, type Actor, type CampaignState, type Command } from './contracts';
import { capabilities, planFingerprint } from './playbook';
import { assertHostingContinuity, hostingCampaignLabel, hostingHash } from './hosting';

export class CampaignError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message); }
}
export function requireRole(a: Actor, min: 'creator' | 'approver') {
  const roles = ['viewer', 'creator', 'approver', 'admin'];
  if (roles.indexOf(a.role) < roles.indexOf(min)) throw new CampaignError(403, 'forbidden', `${min} permission required`);
}
export function applyCommand(current: CampaignState, command: Command, actor: Actor, now = new Date()): CampaignState {
  requireRole(actor, ['approve', 'authorize_launch', 'authorize_activation', 'save_publication_profile'].includes(command.type) ? 'approver' : 'creator');
  if (current.status === 'closed') throw new CampaignError(409, 'closed', 'This campaign is closed. Start a new campaign for another round.');
  const state = structuredClone(current);
  const fingerprint = planFingerprint(current);
  if (command.type === 'apply_naming') {
    if (current.status !== 'draft') throw new CampaignError(409,'name_locked','Apply naming only to a draft; this never renames a platform campaign.');
    const b = current.preparation;
    if (!b?.channel || !b.campaignKey || !b.initiativeKey) throw new CampaignError(400,'identity_missing','Resolve the saved campaign identity before applying its name.');
    state.title = hostingCampaignLabel(current.id,b);
  }
  if (command.type === 'save_preparation') {
    if (current.status !== 'draft') throw new CampaignError(409, 'preparation_locked', 'Prepare in a draft campaign. Approved or authorized launch plans stay separate.');
    try { assertHostingContinuity(current.preparation, command.preparation); }
    catch (e) { throw new CampaignError(409, 'identity_conflict', (e as Error).message); }
    state.preparation = command.preparation;
    state.publicationAuthorization = null;
    if (command.preparation.channel && command.preparation.campaignKey && command.preparation.initiativeKey)
      state.title = hostingCampaignLabel(current.id,command.preparation);
  }
  if (command.type === 'revise_measurement') {
    if (current.status !== 'draft' || !current.preparation) throw new CampaignError(409,'preparation_locked','Revise measurement on a saved draft preparation.');
    if (command.previousHash !== hostingHash(current.preparation.measurement ?? null)) throw new CampaignError(409,'measurement_conflict','Measurement changed; reload before revising.');
    state.preparation!.measurement = command.measurement;
    state.preparation!.primaryOutcome = command.measurement.primaryMeasure;
    state.publicationAuthorization = null;
  }
  if (command.type === 'save_publication_profile') {
    if (current.status !== 'draft') throw new CampaignError(409,'preparation_locked','Publication settings belong to a draft preparation.');
    state.publicationProfile = command.profile; state.publicationAuthorization = null;
  }
  if (command.type === 'save_notes') state.planningNotes = command.notes;
  if (command.type === 'save_brief') {
    state.brief = command.brief; state.title = command.brief.title;
    state.publicationAuthorization = null;
    state.approval = null; state.launch = null; state.status = 'draft'; state.playbookVersion = PLAYBOOK_VERSION;
  }
  if (command.type === 'approve') {
    if (!state.brief) throw new CampaignError(400, 'missing_brief', 'Save a complete campaign memo first');
    if (command.fingerprint !== fingerprint) throw new CampaignError(409, 'stale_plan', 'The plan changed. Read and review the current memo.');
    state.approval = { actor: actor.user_id, at: now.toISOString(), fingerprint }; state.status = 'approved'; state.launch = null;
    state.publicationAuthorization = null;
  }
  if (command.type === 'authorize_launch') {
    if (!state.brief || !state.approval || state.approval.fingerprint !== fingerprint || command.fingerprint !== fingerprint)
      throw new CampaignError(409, 'not_approved', 'Launch requires approval of this exact plan');
    if (state.launch && state.launch.fingerprint === fingerprint && Date.parse(state.launch.expiresAt) > now.getTime())
      throw new CampaignError(409, 'already_authorized', 'A launch is already authorized for this plan. Resume it rather than creating another.');
    if (Date.parse(state.brief.spendEndsAt) <= now.getTime()) throw new CampaignError(400, 'expired_schedule', 'The spending window has ended');
    state.launch = { id: randomUUID(), fingerprint, actor: actor.user_id, at: now.toISOString(),
      expiresAt: new Date(Math.min(now.getTime() + 24 * 3600_000, Date.parse(state.brief.spendEndsAt))).toISOString(), status: 'authorized', blockers: [] };
    state.status = 'launch_authorized';
  }
  if (command.type === 'attempt_launch') {
    if (!state.launch || state.launch.fingerprint !== fingerprint || Date.parse(state.launch.expiresAt) <= now.getTime())
      throw new CampaignError(409, 'authorization_required', 'Authorize the current plan before attempting launch');
    // No network call or pretend success. The handoff must implement the adapter and durable per-step receipts first.
    state.launch.status = 'blocked'; state.launch.blockers = capabilities().filter(c => state.brief?.channels.some(p => p.channel === c.channel)).map(c => `${c.channel}: ${c.reason}`);
    state.status = 'launch_blocked';
  }
  if (command.type === 'authorize_activation') {
    if (state.status !== 'launch_authorized' || !state.brief || !state.approval || !state.launch
      || state.launch.status !== 'authorized' || state.approval.fingerprint !== fingerprint
      || state.launch.fingerprint !== fingerprint || command.fingerprint !== fingerprint)
      throw new CampaignError(409, 'not_approved', 'Activation requires the exact approved, published plan');
    if (Date.parse(state.launch.expiresAt) <= now.getTime() || Date.parse(state.brief.spendEndsAt) <= now.getTime())
      throw new CampaignError(409, 'expired_authorization', 'Publication authorization or spending window expired');
    if (state.launch.activation && Date.parse(state.launch.activation.expiresAt) > now.getTime())
      throw new CampaignError(409, 'already_authorized', 'Activation is already authorized. Resume it rather than issuing another grant.');
    // The API and database require successful paused-build/readback receipts before recording this separate grant.
    state.launch.activation = { id: randomUUID(), launchId: state.launch.id, fingerprint, actor: actor.user_id,
      at: now.toISOString(), expiresAt: new Date(Math.min(now.getTime() + 3600_000, Date.parse(state.launch.expiresAt))).toISOString() };
  }
  if (command.type === 'import_metrics') {
    if (!state.brief) throw new CampaignError(400, 'missing_brief', 'A memo is needed to interpret performance');
    if (command.batch.currency !== state.brief.currency || command.batch.timezone !== state.brief.timezone || command.batch.outcome !== state.brief.primaryOutcome)
      throw new CampaignError(400, 'measurement_mismatch', 'Currency, timezone and outcome must agree with the memo');
  }
  if (command.type === 'close') {
    if (!state.brief || now.getTime() < Date.parse(state.brief.analyzeAfter)) throw new CampaignError(409, 'not_due', 'Wait until the memo’s analysis date to close the campaign');
    state.status = 'closed';
  }
  state.revision += 1;
  return state;
}
