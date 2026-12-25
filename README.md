# nexnode v0.1
Needs Node 18+.

    npm install
    npm start

Open http://localhost:4545. The first public link downloads cloudflared.

- Frontend and backend: click "Add service" and set each folder and port.
- Commands run in order and stop at the first failure. Put the server command last.
- If the frontend calls localhost for the API, visitors can't reach it. Use a Vite proxy.
- Names come from your zip or folder. A repeat upload gets -2, -3.
- Public links are open to anyone who has them. Never tunnel port 4545.
