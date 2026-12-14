// Email templates (spec 06 §5.2). Every template has a plain-text and an HTML version; variables are
// HTML-escaped. Emails never contain photos, ID documents or ID numbers — links go to the app (login).
// Variables are a snapshot taken when the Notification row is created (times pre-rendered in campus tz).

import { escapeHtml } from './format';

export const TEMPLATE_KEYS = [
  'ROUND_BOOKED_CANDIDATE',
  'ROUND_BOOKED_INTERVIEWER',
  'ROUND_RESCHEDULED_CANDIDATE',
  'ROUND_RESCHEDULED_INTERVIEWER',
  'ROUND_CANCELLED_CANDIDATE',
  'ROUND_CANCELLED_INTERVIEWER',
  'GATE_REJECTED_HR',
  'OVERSTAY_SECURITY',
] as const;
export type TemplateKey = (typeof TEMPLATE_KEYS)[number];

export type TemplateVars = Record<string, string | number | null | undefined>;

export interface RenderContext {
  senderName: string;
  replyTo?: string | null;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

/** A paragraph: plain string, or a [label, value] row, or a link. */
type Block = string | { label: string; value: string | number | null | undefined } | { link: string; text: string };

interface Def {
  subject: (v: TemplateVars) => string;
  greeting: (v: TemplateVars) => string;
  blocks: (v: TemplateVars) => Block[];
}

const s = (v: unknown) => (v === null || v === undefined ? '' : String(v));
const when = (v: TemplateVars, p = '') => `${s(v[p + 'date'])}, ${s(v[p + 'start_time'])}–${s(v[p + 'end_time'])} ${s(v.timezone)}`;
const reasonBlock = (v: TemplateVars): Block[] => (v.reason ? [{ label: 'Reason', value: v.reason }] : []);

const DEFS: Record<TemplateKey, Def> = {
  ROUND_BOOKED_CANDIDATE: {
    subject: (v) => `Interview scheduled: ${s(v.position)}, Round ${s(v.round_number)} on ${s(v.date)}`,
    greeting: (v) => `Dear ${s(v.candidate_name)},`,
    blocks: (v) => [
      `Your interview for ${s(v.position)} (Round ${s(v.round_number)}) has been scheduled.`,
      { label: 'When', value: when(v) },
      { label: 'Interviewer', value: v.interviewer_name },
      { label: 'Where', value: v.campus_name },
      'At the gate, please bring the ID document you submitted. Security will verify your identity before you enter.',
      'If you have any questions, reply to this email.',
    ],
  },
  ROUND_BOOKED_INTERVIEWER: {
    subject: (v) => `New interview: ${s(v.candidate_name)}, Round ${s(v.round_number)}, ${s(v.date)} ${s(v.start_time)}`,
    greeting: (v) => `Hello ${s(v.interviewer_name)},`,
    blocks: (v) => [
      `An interview has been booked in one of your slots.`,
      { label: 'Candidate', value: v.candidate_name },
      { label: 'Position', value: v.position },
      { label: 'Round', value: v.round_number },
      { label: 'When', value: when(v) },
      { link: s(v.app_link), text: 'Open in the app' },
    ],
  },
  ROUND_RESCHEDULED_CANDIDATE: {
    subject: (v) => `Interview rescheduled: ${s(v.position)}, Round ${s(v.round_number)}`,
    greeting: (v) => `Dear ${s(v.candidate_name)},`,
    blocks: (v) => [
      `Your interview for ${s(v.position)} (Round ${s(v.round_number)}) has been moved.`,
      { label: 'Was', value: when(v, 'old_') },
      { label: 'Now', value: when(v) },
      { label: 'Interviewer', value: v.interviewer_name },
      { label: 'Where', value: v.campus_name },
      ...reasonBlock(v),
      'At the gate, please bring the ID document you submitted.',
      'If you have any questions, reply to this email.',
    ],
  },
  ROUND_RESCHEDULED_INTERVIEWER: {
    subject: (v) => `Interview moved: ${s(v.candidate_name)}, Round ${s(v.round_number)}`,
    greeting: (v) => `Hello ${s(v.interviewer_name)},`,
    blocks: (v) => [
      `An interview in your schedule has been moved.`,
      { label: 'Candidate', value: v.candidate_name },
      { label: 'Position', value: v.position },
      { label: 'Was', value: when(v, 'old_') },
      { label: 'Now', value: when(v) },
      ...reasonBlock(v),
      { link: s(v.app_link), text: 'Open in the app' },
    ],
  },
  ROUND_CANCELLED_CANDIDATE: {
    subject: (v) => `Interview cancelled: ${s(v.position)}, Round ${s(v.round_number)} on ${s(v.date)}`,
    greeting: (v) => `Dear ${s(v.candidate_name)},`,
    blocks: (v) => [
      `Your interview for ${s(v.position)} (Round ${s(v.round_number)}) has been cancelled.`,
      { label: 'Was scheduled for', value: when(v) },
      ...reasonBlock(v),
      'If you have any questions, reply to this email and our HR team will get back to you.',
    ],
  },
  ROUND_CANCELLED_INTERVIEWER: {
    subject: (v) => `Interview cancelled: ${s(v.candidate_name)}, Round ${s(v.round_number)}, ${s(v.date)}`,
    greeting: (v) => `Hello ${s(v.interviewer_name)},`,
    blocks: (v) => [
      `An interview in your schedule has been cancelled.`,
      { label: 'Candidate', value: v.candidate_name },
      { label: 'Position', value: v.position },
      { label: 'Was scheduled for', value: when(v) },
      ...reasonBlock(v),
    ],
  },
  GATE_REJECTED_HR: {
    subject: (v) => `Gate rejection: ${s(v.candidate_name)} (${s(v.position)}) at ${s(v.rejected_time)}`,
    greeting: () => 'Hello,',
    blocks: (v) => [
      `Security did not let ${s(v.candidate_name)} onto campus.`,
      { label: 'Candidate', value: v.candidate_name },
      { label: 'Position', value: v.position },
      { label: 'Rejected at', value: v.rejected_time },
      { label: 'Guard', value: v.guard_name },
      { label: 'Reason', value: v.reason },
      ...(v.next_round ? [{ label: 'Next round', value: v.next_round }] : []),
      'Photos and ID images are not included in this email. You can review them in the app.',
      { link: s(v.app_link), text: 'Open the verification record' },
    ],
  },
  OVERSTAY_SECURITY: {
    subject: (v) => `Still on campus: ${s(v.candidate_name)}, ${s(v.minutes_since_completion)} min after interview`,
    greeting: () => 'Hello,',
    blocks: (v) => [
      `${s(v.candidate_name)} finished their interview but has not checked out.`,
      { label: 'Checked in', value: v.checked_in_time },
      { label: 'Interview completed', value: v.completed_time },
      { label: 'Minutes since completion', value: v.minutes_since_completion },
      { link: s(v.app_link), text: 'Open "Interview done, still on campus"' },
    ],
  },
};

export function isTemplateKey(k: string): k is TemplateKey {
  return (TEMPLATE_KEYS as readonly string[]).includes(k);
}

export function renderTemplate(key: TemplateKey, vars: TemplateVars, ctx: RenderContext): RenderedEmail {
  const def = DEFS[key];
  const blocks = def.blocks(vars);
  const subject = def.subject(vars).replace(/[\r\n]+/g, ' ').slice(0, 250);
  const textLines: string[] = [def.greeting(vars), ''];
  const htmlParts: string[] = [`<p>${escapeHtml(def.greeting(vars))}</p>`];
  let rows: string[] = [];
  const flushRows = () => {
    if (rows.length) htmlParts.push(`<table cellpadding="4" style="border-collapse:collapse">${rows.join('')}</table>`);
    rows = [];
  };
  for (const b of blocks) {
    if (typeof b === 'string') {
      flushRows();
      textLines.push(b, '');
      htmlParts.push(`<p>${escapeHtml(b)}</p>`);
    } else if ('label' in b) {
      textLines.push(`${b.label}: ${s(b.value)}`);
      rows.push(`<tr><td style="color:#555">${escapeHtml(b.label)}</td><td><strong>${escapeHtml(b.value)}</strong></td></tr>`);
    } else {
      flushRows();
      if (!b.link) continue;
      textLines.push('', `${b.text}: ${b.link}`, '');
      htmlParts.push(`<p><a href="${escapeHtml(b.link)}">${escapeHtml(b.text)}</a></p>`);
    }
  }
  flushRows();
  textLines.push('', `— ${ctx.senderName}`);
  htmlParts.push(`<p style="color:#555">— ${escapeHtml(ctx.senderName)}</p>`);
  const text = textLines.join('\n').replace(/\n{3,}/g, '\n\n');
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;font-size:14px;color:#1b2430">${htmlParts.join('')}</body></html>`;
  return { subject, text, html };
}
