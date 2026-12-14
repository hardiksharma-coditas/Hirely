// Password policy (spec 01 BR-2, BR-13): 10–128 chars, not equal to the email, not a common password.
// No forced character classes, no periodic expiry.
import { randomInt } from 'node:crypto';

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 128;
export const GENERATED_PASSWORD_LENGTH = 18;

// Common passwords of 10+ characters (shorter ones already fail the length rule). Compared lower-cased.
const COMMON_PASSWORDS = new Set(
  [
    '1234567890', '0123456789', '12345678910', '123456789012', '1234567890123', 'qwertyuiop', 'qwertyuiop123',
    'asdfghjkl;', 'zxcvbnm123', '1q2w3e4r5t', '1qaz2wsx3edc', 'qazwsxedcrfv', 'qwerty12345', 'qwerty123456',
    'password12', 'password123', 'password1234', 'password12345', 'password!1', 'password@123', 'password#1',
    'passw0rd123', 'p@ssword123', 'p@ssw0rd123', 'iloveyou12', 'iloveyou123', 'welcome123', 'welcome1234',
    'welcome@123', 'letmein123', 'letmein1234', 'admin12345', 'admin123456', 'administrator', 'administrator1',
    'changeme123', 'changeme1234', 'default123', 'football123', 'baseball123', 'basketball', 'sunshine123',
    'princess123', 'superman123', 'trustno1234', 'starwars123', 'monkey12345', 'dragon12345', 'master12345',
    'abcdefghij', 'abcdefghijk', 'abc1234567', 'abcd123456', 'aaaaaaaaaa', '1111111111', '0000000000',
    '9876543210', '1122334455', '1234512345', '1234554321', '123123123123', 'india12345', 'india@123',
    'computer123', 'internet123', 'whatever123', 'qwertyqwerty', 'michael123', 'jennifer123', 'jessica123',
    'charlie123', 'shadow12345', 'mustang123', 'liverpool1', 'chocolate1', 'interview123', 'campus1234',
    'security123', 'security1234', 'interviews1', 'Campus-Dev-2026!'.toLowerCase(),
  ].map((p) => p.toLowerCase()),
);

export type PasswordPolicyViolation = 'TOO_SHORT' | 'TOO_LONG' | 'SAME_AS_EMAIL' | 'TOO_COMMON';

export const PASSWORD_POLICY_HINT = `Use ${PASSWORD_MIN}–${PASSWORD_MAX} characters. It must not be your email address or a common password. A passphrase of a few words works well.`;

const VIOLATION_MESSAGES: Record<PasswordPolicyViolation, string> = {
  TOO_SHORT: `Password must be at least ${PASSWORD_MIN} characters.`,
  TOO_LONG: `Password must be at most ${PASSWORD_MAX} characters.`,
  SAME_AS_EMAIL: 'Password must not be the same as the email address.',
  TOO_COMMON: 'This password is too common. Choose something less guessable.',
};

/** Returns the first violation, or null when the password is acceptable. */
export function checkPasswordPolicy(password: string, email?: string | null): PasswordPolicyViolation | null {
  const len = [...password].length;
  if (len < PASSWORD_MIN) return 'TOO_SHORT';
  if (len > PASSWORD_MAX) return 'TOO_LONG';
  const lower = password.trim().toLowerCase();
  if (email && lower === email.trim().toLowerCase()) return 'SAME_AS_EMAIL';
  if (COMMON_PASSWORDS.has(lower)) return 'TOO_COMMON';
  return null;
}

export function passwordViolationMessage(v: PasswordPolicyViolation): string {
  return VIOLATION_MESSAGES[v];
}

// No look-alike characters (0/O, 1/l/I) so the admin can read it out.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

/** Random temporary password (BR-13: ≥ 16 random characters). Grouped for readability: xxxxxx-xxxxxx-xxxxxx. */
export function generateTemporaryPassword(): string {
  const groups: string[] = [];
  for (let g = 0; g < 3; g++) {
    let s = '';
    for (let i = 0; i < GENERATED_PASSWORD_LENGTH / 3; i++) s += ALPHABET[randomInt(ALPHABET.length)];
    groups.push(s);
  }
  return groups.join('-');
}
