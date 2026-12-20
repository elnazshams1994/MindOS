import net from 'node:net';

export interface ScanResult { clean: boolean; signature?: string }
/** Malware scanning for uploaded files (plan §Phase 3: attachments are scanned before they are stored). */
export interface MalwareScanner {
  readonly name: string;
  scan(data: Buffer): Promise<ScanResult>;
}

/** The standard antivirus test file. Harmless by design; every scanner reports it. */
const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/**
 * Development and test only: recognises the EICAR test file and nothing else.
 * Production refuses to start with it (config: MALWARE_SCANNER=clamd).
 */
export class DevScanner implements MalwareScanner {
  readonly name = 'dev-eicar';
  async scan(data: Buffer): Promise<ScanResult> {
    return data.includes(Buffer.from(EICAR)) ? { clean: false, signature: 'Eicar-Test-Signature' } : { clean: true };
  }
}

/**
 * ClamAV daemon over TCP (clamd INSTREAM). The file goes only to the internal clamd host.
 * Protocol: "zINSTREAM\0", then chunks of <uint32 length BE><bytes>, then a zero-length chunk;
 * the answer is "stream: OK" or "stream: <signature> FOUND".
 * Any error (unreachable, timeout, size limit, unexpected answer) throws: the caller must refuse the upload.
 */
export class ClamdScanner implements MalwareScanner {
  readonly name = 'clamd';
  constructor(private host: string, private port: number, private timeoutMs = 30_000) {}

  scan(data: Buffer): Promise<ScanResult> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const out: Buffer[] = [];
      let settled = false;
      const done = (err: Error | null, r?: ScanResult) => {
        if (settled) return;
        settled = true;
        sock.destroy();
        if (err) reject(err); else resolve(r!);
      };
      sock.setTimeout(this.timeoutMs, () => done(new Error('clamd timeout')));
      sock.on('error', () => done(new Error('clamd unreachable')));
      sock.on('data', (d: Buffer) => out.push(d));
      sock.on('end', () => {
        const answer = Buffer.concat(out).toString('utf8').replace(/\0/g, '').trim();
        if (answer === 'stream: OK') return done(null, { clean: true });
        const m = /^stream: (.+) FOUND$/.exec(answer);
        if (m) return done(null, { clean: false, signature: m[1]!.slice(0, 200) });
        done(new Error('clamd error')); // e.g. "INSTREAM size limit exceeded. ERROR"; the answer is not echoed
      });
      sock.on('connect', () => {
        sock.write('zINSTREAM\0');
        const CHUNK = 64 * 1024;
        for (let i = 0; i < data.length; i += CHUNK) {
          const part = data.subarray(i, i + CHUNK);
          const len = Buffer.alloc(4);
          len.writeUInt32BE(part.length);
          sock.write(len);
          sock.write(part);
        }
        sock.write(Buffer.alloc(4)); // end of stream
      });
    });
  }
}
