import { fetchPublicHttps, publicOnlyLookup } from './ssrf.js';

// A rebinding name: public for the pre-fetch check, private for the socket.
// Every other name resolves for real.
jest.mock('node:dns', () => {
  const actual = jest.requireActual('node:dns');
  return {
    ...actual,
    lookup: (host: string, options: object, callback: (...a: unknown[]) => void) => {
      if (host === 'rebind.example') {
        callback(null, [{ address: '10.0.0.7', family: 4 }]);
        return;
      }
      if (host === 'public.example') {
        callback(null, [{ address: '93.184.215.14', family: 4 }]);
        return;
      }
      actual.lookup(host, options, callback);
    },
  };
});

const lookupOnce = (host: string, all: boolean) =>
  new Promise<{ err: NodeJS.ErrnoException | null; result: unknown }>((resolve) => {
    publicOnlyLookup(host, { all }, (err: NodeJS.ErrnoException | null, address: unknown) =>
      resolve({ err, result: address })
    );
  });

describe('publicOnlyLookup', () => {
  it('refuses a name that resolves to a private address at connection time', async () => {
    const { err } = await lookupOnce('rebind.example', false);
    expect(err?.code).toBe('ENOTPUBLIC');
  });

  it('refuses localhost', async () => {
    const { err } = await lookupOnce('localhost', true);
    expect(err?.code).toBe('ENOTPUBLIC');
  });

  it('passes a public address through, in both callback shapes', async () => {
    await expect(lookupOnce('public.example', false)).resolves.toEqual({
      err: null,
      result: '93.184.215.14',
    });
    await expect(lookupOnce('public.example', true)).resolves.toEqual({
      err: null,
      result: [{ address: '93.184.215.14', family: 4 }],
    });
  });
});

describe('fetchPublicHttps', () => {
  it('never connects when the socket lookup lands on a private address', async () => {
    await expect(fetchPublicHttps('https://rebind.example/.well-known/lnurlp/x')).rejects.toThrow(
      /non-public address/
    );
  });

  it('refuses plaintext http', async () => {
    await expect(fetchPublicHttps('http://public.example/')).rejects.toThrow(/non-https/);
  });
});
