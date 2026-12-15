# Browser tests for offline mode

These drive a real Chrome: sign in, cut the network, take an order, reload offline, reconnect, and check the server. They cannot run in CI without a browser, so run them by hand before a release that touches the screens.

1. `npm run db:up && npm run migrate`, create the demo hotel (see the main README), and start the API: `PORT=3100 npm run dev`
2. `cd e2e && npm install && CHROME_PATH=/path/to/chrome npm run offline`

They use the `demo-hotel` hotel (owner@demo.test) and leave a few test orders behind.
