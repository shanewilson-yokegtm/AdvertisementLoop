/** Client-safe names shared by the page and the server. */
export const ACTIONS = ['promote', 'keep_benchmark', 'let_expire', 'pause', 'retest', 'hold'] as const;
export type Action = typeof ACTIONS[number];
export const ACTION_LABELS: Record<Action, string> = { promote: 'Promote', keep_benchmark: 'Keep as benchmark', let_expire: 'Let expire', pause: 'Pause', retest: 'Retest', hold: 'Hold for data' };
export type SourceKey = 'meta' | 'signups' | 'library' | 'pages';
export const SOURCE_LABELS: Record<SourceKey, string> = { meta: 'Meta delivery', signups: 'Signup tracker', library: 'Library', pages: 'Landing pages' };
export type Agent = 'meta' | 'check_in' | 'creative' | 'campaign';
export const AGENT_LABELS: Record<Agent, string> = { meta: 'Meta agent', check_in: 'Check-in agent', creative: 'Creative agent', campaign: 'Campaign agent' };
