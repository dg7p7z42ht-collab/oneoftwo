import { createHandler } from './handler.mjs';

Deno.serve(createHandler({
  projectUrl: Deno.env.get('SUPABASE_URL'),
  storageKey: Deno.env.get('ONEOFTWO_PHOTO_STORAGE_KEY') ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'),
  allowedOrigins: Deno.env.get('ONEOFTWO_PHOTO_ORIGINS') ?? 'https://oneoftwo.com'
}));
