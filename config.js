// Tandoor Tales — Google sign-in configuration.
// The Google OAuth Client ID is a PUBLIC identifier (not a secret).
// How to get one: Google Cloud Console -> APIs & Services -> Credentials ->
// Create Credentials -> OAuth client ID (Web application), then add the live
// site origin (e.g. https://tandoor-tales.onrender.com) under "Authorized
// JavaScript origins" and paste the Client ID below.
// Until a real Client ID is set here, the app shows "Google login setup
// pending" and the Google button stays disabled — login is never faked.
// On Render you can also set the GOOGLE_CLIENT_ID env var instead; the
// server then serves this file with that value filled in.
window.APP_CONFIG = {
  GOOGLE_CLIENT_ID: '509746185436-979ek8mmt9d7raha3m0ef0jinj7b20bo.apps.googleusercontent.com'
};
