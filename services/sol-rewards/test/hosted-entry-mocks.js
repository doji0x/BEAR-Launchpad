export const createClientFromRequest = () => globalThis.hostedAuthFixture;
export const secrets = { get: () => { throw new Error('UNEXPECTED_SECRET_READ'); } };
export const hostedRuntime = () => { throw new Error('UNEXPECTED_SIGNER_OR_RPC'); };
