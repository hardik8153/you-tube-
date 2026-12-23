// One-time helper: performs Google OAuth2 consent in your browser and prints the REFRESH_TOKEN.
// Usage: npm run auth   (CLIENT_ID and CLIENT_SECRET must already be in .env)
import 'dotenv/config';
import http from 'node:http';
import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import { google } from 'googleapis';

const PORT = Number(process.env.AUTH_PORT || 53682);
const REDIRECT_URI = `http://127.0.0.1:${PORT}/oauth2callback`;
const SCOPES = ['https://www.googleapis.com/auth/youtube.upload'];

const { CLIENT_ID, CLIENT_SECRET } = process.env;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Missing CLIENT_ID / CLIENT_SECRET in .env. Create an OAuth client of type "Desktop app" first (see README, step 4).');
  process.exit(1);
}

const oauth2 = new google.auth.OAuth2(CLIENT_ID, CLIENT_SECRET, REDIRECT_URI);
const state = crypto.randomBytes(16).toString('hex');
const authUrl = oauth2.generateAuthUrl({
  access_type: 'offline', // needed to receive a refresh token
  prompt: 'consent', // forces a refresh token even if you authorised before
  scope: SCOPES,
  state,
});

function openBrowser(url) {
  const cmd =
    process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd, () => {
    /* if it fails, the user can open the printed URL manually */
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, REDIRECT_URI);
    if (url.pathname !== '/oauth2callback') {
      res.writeHead(404).end('Not found');
      return;
    }
    if (url.searchParams.get('state') !== state) {
      res.writeHead(400).end('State mismatch. Please run `npm run auth` again.');
      return;
    }
    const error = url.searchParams.get('error');
    if (error) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`Authorization failed: ${error}`);
      console.error(`\nAuthorization failed: ${error}`);
      server.close();
      process.exit(1);
    }
    const code = url.searchParams.get('code');
    const { tokens } = await oauth2.getToken(code);

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<h2>Success!</h2><p>You can close this tab and return to the terminal.</p>');

    if (!tokens.refresh_token) {
      console.error(
        '\nGoogle did not return a refresh token. Remove this app at https://myaccount.google.com/permissions and run `npm run auth` again.',
      );
      server.close();
      process.exit(1);
    }
    console.log('\n✅ Success! Add this line to your .env file:\n');
    console.log(`REFRESH_TOKEN=${tokens.refresh_token}\n`);
    server.close();
    process.exit(0);
  } catch (err) {
    console.error('\nToken exchange failed:', err.message);
    res.writeHead(500).end('Token exchange failed. See terminal.');
    server.close();
    process.exit(1);
  }
});

server.on('error', (err) => {
  console.error(`Could not start local server on port ${PORT}: ${err.message}. Set AUTH_PORT in .env to another port.`);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Opening your browser to authorise YouTube uploads...');
  console.log('If it does not open automatically, visit this URL manually:\n');
  console.log(authUrl + '\n');
  console.log(`Waiting for Google to redirect to ${REDIRECT_URI} ...`);
  openBrowser(authUrl);
});
