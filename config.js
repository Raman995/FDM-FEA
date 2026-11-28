// Public configuration for the Onshape integration. Nothing here is secret:
// the OAuth client ID is public by design, and the client secret lives only in the
// Cloudflare Worker (see README, "Run it inside Onshape").
window.FDMFEA_CONFIG = {
  // OAuth client ID from the Onshape Developer Portal (OAuth applications -> your app).
  clientId: '6345IIMSF4NHTZOBFZQRUXFI3P5EARAUDPJDGXY=',
  // URL of your deployed Cloudflare Worker, e.g. 'https://fdm-fea-auth.yourname.workers.dev'
  workerUrl: 'https://fdm-fea-auth.kasabrukhaur.workers.dev',
  // Must match the redirect URL registered in the Developer Portal exactly. Leave empty to
  // use oauth-callback.html next to this page (recommended).
  redirectUri: '',
  oauthUrl: 'https://oauth.onshape.com',
};
