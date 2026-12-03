import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { runPostTool } from './post-tool.ts';

function captureStream(): { readonly stream: PassThrough; readonly text: () => string } {
  const stream = new PassThrough();
  const chunks: Array<Buffer> = [];
  stream.on('data', (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  });
  return {
    stream,
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

describe('CLI worker post-tool argument parsing & invocation security', () => {
  it('accepts Markdown list bodies starting with "-" without requiring "--" while rejecting unknown flags', async () => {
    const received: Array<{ readonly requestId: string; readonly body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Array<Buffer> = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { requestId: string; body: string };
        received.push(parsed);
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr === null || typeof addr === 'string') {
      server.close();
      throw new Error('Expected TCP port');
    }

    const dir = mkdtempSync(join(tmpdir(), 'amadeus-post-tool-test-'));
    const invocationPath = join(dir, 'invocation.json');
    writeFileSync(
      invocationPath,
      JSON.stringify({
        apiBaseUrl: `http://localhost:${addr.port}`,
        credential: 'test-token',
        threadId: 'thr-1',
      }),
      'utf8',
    );
    const env: NodeJS.ProcessEnv = { AMADEUS_INVOCATION_FILE: invocationPath };

    try {
      // 1. Markdown bullet list starting with "- " without "--"
      const out1 = captureStream();
      const err1 = captureStream();
      const code1 = await runPostTool(['--request-id', 'req-md-1', '- item 1\n- item 2'], {
        env,
        stdout: out1.stream,
        stderr: err1.stream,
      });
      expect(code1, err1.text()).toBe(0);
      expect(received[0]).toEqual({ requestId: 'req-md-1', body: '- item 1\n- item 2' });

      // 2. Horizontal rule "---" and multi-token body with trailing "- bullet"
      const out2 = captureStream();
      const err2 = captureStream();
      const code2 = await runPostTool(['Summary:', '- bullet', '---'], {
        env,
        stdout: out2.stream,
        stderr: err2.stream,
      });
      expect(code2, err2.text()).toBe(0);
      expect(received[1]?.body).toBe('Summary: - bullet ---');

      // 3. Explicit "--" escapes literal "--unknown-flag" as body
      const out3 = captureStream();
      const err3 = captureStream();
      const code3 = await runPostTool(['--', '--unknown-flag', 'text'], {
        env,
        stdout: out3.stream,
        stderr: err3.stream,
      });
      expect(code3, err3.text()).toBe(0);
      expect(received[2]?.body).toBe('--unknown-flag text');

      // 4. Genuine unknown flags before body are still rejected
      const err4 = captureStream();
      const code4 = await runPostTool(['--unknown-flag', 'body'], {
        env,
        stdout: captureStream().stream,
        stderr: err4.stream,
      });
      expect(code4).toBe(1);
      expect(err4.text()).toContain('Unknown option for post: --unknown-flag');

      const err5 = captureStream();
      const code5 = await runPostTool(['-x', 'body'], {
        env,
        stdout: captureStream().stream,
        stderr: err5.stream,
      });
      expect(code5).toBe(1);
      expect(err5.text()).toContain('Unknown option for post: -x');

      // 5. Non-loopback apiBaseUrl in AMADEUS_INVOCATION_FILE is rejected
      const badInvocationPath = join(dir, 'bad-invocation.json');
      writeFileSync(
        badInvocationPath,
        JSON.stringify({ apiBaseUrl: 'http://evil.example.com:7801', credential: 'tok' }),
        'utf8',
      );
      const err6 = captureStream();
      const code6 = await runPostTool(['hello'], {
        env: { AMADEUS_INVOCATION_FILE: badInvocationPath },
        stdout: captureStream().stream,
        stderr: err6.stream,
      });
      expect(code6).toBe(1);
      expect(err6.text()).toContain('loopback');
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
