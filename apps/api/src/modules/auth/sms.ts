import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

/** Adapter boundary (Vol4 integrations): swap for a real Iranian SMS provider in staging/production. */
export interface SmsSender {
  send(toE164: string, text: string): Promise<void>;
}

/** Development only: writes messages to .data/dev-outbox.jsonl instead of sending or logging them. */
export class DevOutboxSms implements SmsSender {
  constructor(private readonly file = path.resolve('.data', 'dev-outbox.jsonl')) {}
  async send(to: string, text: string): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await appendFile(this.file, JSON.stringify({ at: new Date().toISOString(), to, text }) + '\n', 'utf8');
  }
}

export class MemorySms implements SmsSender {
  readonly sent: { to: string; text: string }[] = [];
  async send(to: string, text: string): Promise<void> {
    this.sent.push({ to, text });
  }
  last(to: string): string | undefined {
    return [...this.sent].reverse().find((m) => m.to === to)?.text;
  }
}

// Message texts never contain clinical (L3) content.
export const SmsText = {
  otp: (code: string) => `MindOS\nکد ورود شما: ${code}\nاین کد را در اختیار هیچ‌کس قرار ندهید.`,
  invitation: (clinicName: string, link: string) => `MindOS\nشما به ${clinicName} دعوت شده‌اید:\n${link}`,
};
