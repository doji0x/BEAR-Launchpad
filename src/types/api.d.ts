import '@base44/sdk';
import '@tanstack/react-query';

// The platform serves UploadPublicFile through the SDK's integration proxy.
// SDK 0.8.x still declares its older UploadFile name. Keep the current endpoint.
// https://github.com/base44/skills/blob/main/skills/base44-platform-integrations-sdk/references/web-spa.md
// Remove this augmentation once the installed SDK supplies this declaration.
declare module '@base44/sdk' {
  interface CoreIntegrations {
    UploadPublicFile(args: { file: File }): Promise<{ file_url: string }>;
  }
}

/** Function requests may include a server error; ordinary Error remains valid. */
interface ApiRequestError extends Error {
  response?: { data?: { error?: string } };
}

declare module '@tanstack/react-query' {
  interface Register {
    defaultError: ApiRequestError;
  }
}
