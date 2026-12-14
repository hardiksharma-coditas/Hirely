// Provider-agnostic email port (spec 06 §5.1, decision O2) and its adapters:
//   - SmtpEmailSender   — nodemailer SMTP, used when SMTP is configured (SMTP_URL or SMTP_HOST).
//   - OutboxEmailSender — dev default: writes each message as .eml (+ .json summary, + .ics) to a folder.
//   - MemoryEmailSender — tests: keeps messages in memory; can be scripted to throw.
// Adapters map provider failures to TransientError (retry) / PermanentError (dead immediately).

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import nodemailer, { type Transporter } from 'nodemailer';
import { config, logger, PROJECT_ROOT } from '../../../core';

export interface EmailAttachment {
  filename: string;
  contentType: string;
  content: Buffer | string;
}

export interface EmailMessage {
  /** = Notification.id (used as Message-ID / provider idempotency key). */
  idempotencyKey: string;
  from: { address: string; name: string };
  replyTo?: string | null;
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments: EmailAttachment[];
}

export interface SendResult {
  providerMessageId: string;
}

export interface EmailSender {
  readonly name: string;
  send(message: EmailMessage): Promise<SendResult>;
}

export class TransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransientError';
  }
}
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PermanentError';
  }
}

function domainOf(addr: string): string {
  return addr.split('@')[1] || 'localhost';
}

function toNodemailer(m: EmailMessage) {
  return {
    messageId: `<${m.idempotencyKey}@${domainOf(m.from.address)}>`,
    from: { name: m.from.name, address: m.from.address },
    replyTo: m.replyTo || undefined,
    to: m.to,
    subject: m.subject,
    text: m.text,
    html: m.html,
    headers: { 'X-Idempotency-Key': m.idempotencyKey },
    attachments: m.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content })),
  };
}

// ───────── in-memory (tests) ─────────

export class MemoryEmailSender implements EmailSender {
  readonly name = 'memory';
  readonly sent: EmailMessage[] = [];
  private script: Array<'transient' | 'permanent' | 'ok'> = [];
  /** Queue outcomes for the next send() calls, e.g. failNext('transient', 3). */
  failNext(kind: 'transient' | 'permanent', times = 1): this {
    for (let i = 0; i < times; i++) this.script.push(kind);
    return this;
  }
  async send(message: EmailMessage): Promise<SendResult> {
    const next = this.script.shift();
    if (next === 'transient') throw new TransientError('Simulated transient failure');
    if (next === 'permanent') throw new PermanentError('Simulated permanent failure');
    this.sent.push(message);
    return { providerMessageId: `memory-${message.idempotencyKey}` };
  }
  clear(): void {
    this.sent.length = 0;
    this.script.length = 0;
  }
}

// ───────── outbox folder (dev) ─────────

export function defaultOutboxDir(): string {
  const p = process.env.EMAIL_OUTBOX_DIR;
  if (p) return path.isAbsolute(p) ? p : path.join(PROJECT_ROOT, p);
  return path.join(PROJECT_ROOT, 'data', 'outbox');
}

export class OutboxEmailSender implements EmailSender {
  readonly name = 'outbox';
  private readonly composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  constructor(readonly dir: string = defaultOutboxDir()) {}

  async send(message: EmailMessage): Promise<SendResult> {
    let raw: Buffer;
    try {
      const info = await this.composer.sendMail(toNodemailer(message));
      raw = info.message as Buffer;
    } catch (err) {
      throw new PermanentError(`Could not compose message: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      mkdirSync(this.dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const base = path.join(this.dir, `${stamp}_${message.idempotencyKey}`);
      writeFileSync(`${base}.eml`, raw);
      writeFileSync(
        `${base}.json`,
        JSON.stringify(
          {
            id: message.idempotencyKey,
            from: message.from,
            replyTo: message.replyTo ?? null,
            to: message.to,
            subject: message.subject,
            text: message.text,
            attachments: message.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType })),
          },
          null,
          2,
        ),
      );
      for (const a of message.attachments) {
        if (a.filename.endsWith('.ics')) writeFileSync(`${base}_${a.filename}`, a.content);
      }
      return { providerMessageId: path.basename(`${base}.eml`) };
    } catch (err) {
      throw new TransientError(`Could not write outbox file: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ───────── SMTP (nodemailer) ─────────

export interface SmtpOptions {
  url?: string | null;
  host?: string;
  port?: number;
  secure?: boolean;
  user?: string;
  pass?: string;
}

export function smtpOptionsFromEnv(): SmtpOptions | null {
  const url = config.email.smtpUrl ?? process.env.SMTP_URL ?? null;
  if (url) return { url };
  const host = process.env.SMTP_HOST;
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT ?? 587);
  return {
    host,
    port,
    secure: process.env.SMTP_SECURE ? ['1', 'true', 'yes'].includes(process.env.SMTP_SECURE.toLowerCase()) : port === 465,
    user: process.env.SMTP_USER || undefined,
    pass: process.env.SMTP_PASS || undefined,
  };
}

/** SMTP semantics: 4xx = transient, 5xx = permanent; network/timeouts = transient. */
export function classifySmtpError(err: unknown): TransientError | PermanentError {
  const e = err as { responseCode?: number; code?: string; message?: string };
  const msg = e?.message ?? String(err);
  if (typeof e?.responseCode === 'number') {
    return e.responseCode >= 500 ? new PermanentError(`SMTP ${e.responseCode}: ${msg}`) : new TransientError(`SMTP ${e.responseCode}: ${msg}`);
  }
  if (e?.code === 'EENVELOPE' || e?.code === 'EMESSAGE' || e?.code === 'EAUTH') return new PermanentError(`${e.code}: ${msg}`);
  return new TransientError(e?.code ? `${e.code}: ${msg}` : msg);
}

export class SmtpEmailSender implements EmailSender {
  readonly name = 'smtp';
  private readonly transport: Transporter;
  constructor(opts: SmtpOptions) {
    this.transport = opts.url
      ? nodemailer.createTransport(opts.url)
      : nodemailer.createTransport({
          host: opts.host,
          port: opts.port,
          secure: opts.secure,
          auth: opts.user ? { user: opts.user, pass: opts.pass ?? '' } : undefined,
          connectionTimeout: 15_000,
          greetingTimeout: 15_000,
          socketTimeout: 30_000,
        });
  }
  async send(message: EmailMessage): Promise<SendResult> {
    try {
      const info = await this.transport.sendMail(toNodemailer(message));
      if (info.rejected && info.rejected.length > 0 && (!info.accepted || info.accepted.length === 0)) {
        throw new PermanentError('All recipients rejected');
      }
      return { providerMessageId: String(info.messageId ?? message.idempotencyKey) };
    } catch (err) {
      if (err instanceof PermanentError || err instanceof TransientError) throw err;
      throw classifySmtpError(err);
    }
  }
}

// ───────── selection ─────────

let current: EmailSender | null = null;

/**
 * The active sender. Tests: MemoryEmailSender. Otherwise SMTP when EMAIL_TRANSPORT=smtp or SMTP
 * settings are present (SMTP_URL / SMTP_HOST), else the outbox folder (EMAIL_OUTBOX_DIR, default data/outbox).
 */
export function getEmailSender(): EmailSender {
  if (current) return current;
  if (config.env === 'test' || config.email.transport === 'memory') {
    current = new MemoryEmailSender();
  } else {
    const smtp = smtpOptionsFromEnv();
    if (smtp && config.email.transport !== 'log') current = new SmtpEmailSender(smtp);
    else if (smtp && process.env.EMAIL_TRANSPORT === undefined) current = new SmtpEmailSender(smtp);
    else {
      if (config.email.transport === 'smtp') logger.warn('EMAIL_TRANSPORT=smtp but no SMTP_URL/SMTP_HOST set; writing emails to the outbox folder');
      current = new OutboxEmailSender();
    }
  }
  logger.info('email transport selected', { transport: current.name });
  return current;
}

/** Swap the sender (tests, or a custom provider). Pass null to re-select from config. */
export function setEmailSender(sender: EmailSender | null): void {
  current = sender;
}
