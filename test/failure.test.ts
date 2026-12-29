import { describe, expect, it } from 'vitest';

import { UpstreamFailure, upstreamFailureReason } from '@/lib/adapters/failure';

describe('upstreamFailureReason', () => {
  it('names a failure the adapters classified', () => {
    expect(upstreamFailureReason(new UpstreamFailure('conflict', 'x'))).toBe('conflict');
  });

  it.each([301, 404, 429, 503, 599])('names the HTTP status %i', (status) => {
    expect(upstreamFailureReason(new UpstreamFailure(`http_${status}`, 'x'))).toBe(`http_${status}`);
  });

  it('does not depend on the class, so a second copy of the module gives the same answer', () => {
    expect(upstreamFailureReason({ upstreamFailure: 'busy' })).toBe('busy');
  });

  // Anything a remote party could have written must not reach the log.
  it.each<[string, unknown]>([
    ['a plain error', new Error('conflict')],
    ['an error named like a reason', Object.assign(new Error('x'), { name: 'conflict', code: 'conflict' })],
    ['a reason that is not listed', { upstreamFailure: 'SECRET remote text' }],
    ['a listed reason inside other text', { upstreamFailure: 'conflict SECRET' }],
    ['a status inside other text', { upstreamFailure: 'http_503\nSECRET' }],
    ['a trailing newline', { upstreamFailure: 'http_503\n' }],
    ['four digits', { upstreamFailure: 'http_5031' }],
    ['a status below 100', { upstreamFailure: 'http_099' }],
    ['a status above 599', { upstreamFailure: 'http_600' }],
    ['a name from Object.prototype', { upstreamFailure: 'toString' }],
    ['an array holding a reason', { upstreamFailure: ['http_503'] }],
    ['a getter that throws', { get upstreamFailure() { throw new Error('SECRET'); } }],
    ['a revoked proxy', (() => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; })()],
    ['a string', 'conflict'],
    ['null', null],
    ['undefined', undefined],
  ])('answers "error" for %s', (_, error) => {
    expect(upstreamFailureReason(error)).toBe('error');
  });
});
