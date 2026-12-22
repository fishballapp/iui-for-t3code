import * as Option from 'effect/Option';
import { describe, expect, it } from 'vitest';
import {
  base64ToBytes,
  constantTimeEqual,
  createStreamAssembler,
  decodeTunnelToDaemonFrame,
  decodeTunnelToRelayFrame,
  encodeRequestFrames,
  encodeResponseFrames,
  encodeTunnelToDaemonFrame,
  encodeTunnelToRelayFrame,
  isAllowedRelaySubpath,
} from './relay';

describe('isAllowedRelaySubpath', () => {
  it('allows browser health, round state/draft/submit, and asset routes only', () => {
    expect(isAllowedRelaySubpath('GET', '/health')).toBe(true);
    expect(isAllowedRelaySubpath('POST', '/health')).toBe(false);
    expect(isAllowedRelaySubpath('GET', '/sessions/a1b2c3d4/rounds/1/state')).toBe(true);
    expect(isAllowedRelaySubpath('POST', '/sessions/a1b2c3d4/rounds/1/state')).toBe(true);
    expect(isAllowedRelaySubpath('POST', '/sessions/a1b2c3d4/rounds/1/draft')).toBe(true);
    expect(isAllowedRelaySubpath('GET', '/sessions/a1b2c3d4/rounds/1/draft')).toBe(false);
    expect(isAllowedRelaySubpath('POST', '/sessions/a1b2c3d4/rounds/2/submit')).toBe(true);
    expect(isAllowedRelaySubpath('POST', '/sessions/a1b2c3d4/rounds/2/assets/img-abc123.png')).toBe(
      true,
    );
    expect(isAllowedRelaySubpath('GET', '/sessions/a1b2c3d4/rounds/2/assets/img-abc123.png')).toBe(
      true,
    );
    expect(isAllowedRelaySubpath('POST', '/callbacks/cb-a1b2c3d4e5f6')).toBe(true);
    expect(isAllowedRelaySubpath('GET', '/callbacks/cb-a1b2c3d4e5f6')).toBe(false);
  });

  it('rejects local-only admin routes and path traversal attempts', () => {
    expect(isAllowedRelaySubpath('POST', '/shutdown')).toBe(false);
    expect(isAllowedRelaySubpath('GET', '/full/a1b2c3d4/1')).toBe(false);
    expect(isAllowedRelaySubpath('GET', '/sessions/../etc/rounds/1/state')).toBe(false);
    expect(isAllowedRelaySubpath('POST', '/sessions/a1b2c3d4/rounds/0/submit')).toBe(false);
    expect(isAllowedRelaySubpath('GET', '/sessions/a1b2c3d4/rounds/1/assets/../meta.json')).toBe(
      false,
    );
    expect(isAllowedRelaySubpath('POST', '/callbacks/cb-a1b2c3d4e5f6/status')).toBe(false);
    expect(isAllowedRelaySubpath('POST', '/callbacks/../sessions/a1b2c3d4')).toBe(false);
    expect(isAllowedRelaySubpath('POST', '/callbacks/ab')).toBe(false);
  });
});

describe('tunnel frame chunking and reassembly', () => {
  it('uses a single frame for payloads within the chunk limit', () => {
    const body = new TextEncoder().encode('{"ok":true}');
    const frames = encodeRequestFrames(
      {
        id: 'req-1',
        method: 'POST',
        path: '/sessions/abcd1234/rounds/1/submit',
        query: '',
        contentType: 'text/plain;charset=UTF-8',
        body,
      },
      64,
    );
    expect(frames).toHaveLength(1);
    const wire = encodeTunnelToDaemonFrame(frames[0]!);
    const decoded = decodeTunnelToDaemonFrame(wire);
    expect(Option.isSome(decoded)).toBe(true);
    if (Option.isSome(decoded) && decoded.value.type === 'req') {
      expect(base64ToBytes(decoded.value.bodyB64)).toEqual(body);
    } else {
      throw new Error('Expected single req frame');
    }
  });

  it('chunks and reassembles multi-chunk binary payloads faithfully', () => {
    const payload = new Uint8Array(250);
    for (let i = 0; i < payload.length; i++) payload[i] = (i * 37) & 0xff;

    const frames = encodeResponseFrames(
      { id: 'res-large', status: 200, contentType: 'image/png', body: payload },
      64,
    );
    expect(frames.length).toBe(6); // start + 4 chunks + end

    const assembler = createStreamAssembler<{ status: number; contentType: string }>(1024);
    let finalBody: Uint8Array | null = null;
    for (const frame of frames) {
      const roundTripped = decodeTunnelToRelayFrame(encodeTunnelToRelayFrame(frame));
      if (Option.isNone(roundTripped)) throw new Error('Frame failed decode');
      const parsed = roundTripped.value;
      if (parsed.type === 'res-start') {
        expect(
          assembler.start(
            parsed.id,
            { status: parsed.status, contentType: parsed.contentType },
            parsed.totalChunks,
          ),
        ).toEqual({ kind: 'pending' });
      } else if (parsed.type === 'res-chunk') {
        expect(assembler.chunk(parsed.id, parsed.seq, parsed.dataB64)).toEqual({
          kind: 'pending',
        });
      } else if (parsed.type === 'res-end') {
        const done = assembler.end(parsed.id);
        if (done.kind !== 'complete') throw new Error('Expected complete stream');
        expect(done.meta).toEqual({ status: 200, contentType: 'image/png' });
        finalBody = done.body;
      }
    }
    expect(finalBody).toEqual(payload);
  });

  it('rejects out-of-order chunks and streams exceeding maxBodyBytes', () => {
    const assembler = createStreamAssembler<string>(10);
    assembler.start('s1', 'meta', 2);
    expect(assembler.chunk('s1', 1, 'AAAA')).toEqual({
      kind: 'error',
      id: 's1',
      reason: 'Out-of-order chunk 1',
    });

    assembler.start('s2', 'meta', 2);
    const overLimit = assembler.chunk('s2', 0, btoa('0123456789abcdef'));
    expect(overLimit).toEqual({
      kind: 'error',
      id: 's2',
      reason: 'Stream exceeded maximum body size',
    });
  });

  it('compares tokens in constant time', async () => {
    expect(await constantTimeEqual('secret-token-123', 'secret-token-123')).toBe(true);
    expect(await constantTimeEqual('secret-token-123', 'secret-token-124')).toBe(false);
    expect(await constantTimeEqual('short', 'longer-secret')).toBe(false);
  });
});
