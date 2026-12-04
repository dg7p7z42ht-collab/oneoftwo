// The public signer runs at the rate-limited Worker ingress. The old direct
// endpoint cannot issue signatures, even with a valid browser JWT.
Deno.serve(() => Response.json({ error: 'photo_signer_moved' }, {
  status: 410,
  headers: { 'Cache-Control': 'private, no-store' }
}));
