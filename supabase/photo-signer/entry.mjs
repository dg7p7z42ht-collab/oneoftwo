import { DurableObject } from 'cloudflare:workers';
import { PhotoQuota as QuotaStorage } from './limits.mjs';
import { createWorker } from './worker.mjs';

export class PhotoQuota extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.quota = new QuotaStorage(ctx);
  }

  fetch(request) { return this.quota.fetch(request); }
}

export default { fetch: createWorker() };
