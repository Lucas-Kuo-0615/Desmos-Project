# Collaborative Desmos

A lightweight real-time collaboration layer around the official Desmos Graphing Calculator API. Multiple people can open the same room URL and collaboratively add, edit, and delete Desmos expressions.

## What this MVP includes

- The full native Desmos Graphing Calculator interface.
- Create a room and invite others with a URL.
- Real-time expression-level upsert/delete synchronization.
- Room persistence in Supabase PostgreSQL.
- Supabase Realtime Broadcast for low-latency updates.
- Online-user presence and display names.
- Viewport pan/zoom broadcast and persistence.
- A revision counter and recovery snapshot when an event gap is detected.

## Important limitations

This is an MVP, not a complete Google Docs clone. Concurrent edits to **different** expressions are handled independently. If two people edit the **same** expression at almost exactly the same time, the last database operation wins. Desmos expression-list reordering and live synchronization of every advanced item (for example, some image/folder-specific operations) may need additional work and testing. The Desmos API's complete serialized state is stored for reloads; the live collaboration path currently focuses on expression changes and viewport movement.

Anyone who has a room URL can edit that room. Treat the UUID in the URL as a bearer invitation token. Do not put confidential work in a public room. For a classroom or production deployment, add Supabase Auth, room membership, role checks, rate limits, and an expiry/deletion policy.

## 1. Get your API keys

### Desmos

1. Visit <https://www.desmos.com/my-api>.
2. Request an API key.
3. Use the key in `config.js`.

The Desmos Graphing Calculator API script is loaded from the official v1.13 endpoint. The API key is visible to users of the website, as intended for a browser-embedded API. Follow Desmos' API terms and usage requirements.

### Supabase

1. Create a project at <https://supabase.com>.
2. Open **Project Settings → API** (or the project's Connect dialog).
3. Copy the Project URL.
4. Copy the **publishable key** (`sb_publishable_...`) or the legacy `anon` key.
5. Never use the Supabase `secret` or `service_role` key in browser code.

## 2. Configure the app

Edit the included `config.js` file. If it is missing, copy the example first:

```bash
cp config.example.js config.js
```

Enter your keys in `config.js`:

```js
export const config = {
  DESMOS_API_KEY: "your_desmos_api_key",
  SUPABASE_URL: "https://your-project-id.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_your_key"
};
```

The Desmos API key and Supabase publishable key are designed to be used in browser code, so they are visible to visitors. Never put a Supabase secret/service-role key or any other server secret in `config.js`.

## 3. Create the database

1. In Supabase, open **SQL Editor**.
2. Create a new query.
3. Paste all contents of `supabase.sql`.
4. Run it.

The SQL creates the `collab_desmos_rooms` table and four RPC functions. The table itself is not directly accessible to anonymous browser clients; the app uses the restricted RPC functions. Supabase Realtime channels are public and keyed by the unguessable room UUID.

No service-role key is needed.

## 4. Run locally

Install Node.js 20 or newer, then:

```bash
npm install
npm run dev
```

Open the local URL printed by Vite, usually <http://localhost:5173>.

Click **Create a room**, then use **Share room** to copy the invitation link. Open the link in another browser or device to test synchronization.

## 5. Build and deploy

```bash
npm run build
```

The production site is generated in `dist/`.

For Vercel:

1. Put this project in a Git repository (do not commit private keys).
2. Import the repository into Vercel.
3. Set the build command to `npm run build`.
4. Set the output directory to `dist`.
5. Make sure the configured `config.js` file is included in the deployment. It contains only browser-visible public keys, not a Supabase secret key.

A simple static deployment works because the browser talks directly to Desmos and Supabase.

## 6. Manual test checklist

- [ ] Create a room in browser A.
- [ ] Open the copied room URL in browser B.
- [ ] Add `y=x^2` in browser A; confirm it appears in B.
- [ ] Add `y=2x+1` in browser B; confirm it appears in A.
- [ ] Edit an existing expression in either browser.
- [ ] Delete an expression and confirm the deletion is shared.
- [ ] Pan or zoom in one browser and confirm the other follows.
- [ ] Refresh both browsers and confirm the graph is restored.
- [ ] Open two different room URLs and confirm changes remain isolated.
- [ ] Temporarily disconnect a browser, reconnect it, and verify it catches up.

## Troubleshooting

- **Desmos does not load:** check the API key, API access approval, browser console, and internet connection.
- **Supabase RPC error:** make sure `supabase.sql` ran successfully in the same project as the URL/key in `config.js`.
- **Realtime won't connect:** check the Supabase project status and browser console. Broadcast channels are public in this MVP.
- **Invalid room:** check that the full room URL, including `?room=...`, was copied.

## Main files

- `index.html` — application shell.
- `src/app.js` — Desmos integration, room management, sync and presence.
- `src/style.css` — responsive visual design.
- `supabase.sql` — schema, RPCs and permissions.
- `config.example.js` — public browser configuration template.

## Team PINs and room management (current build)

The team identities and convenience PINs are configured in the standalone `collaborators.js` file:

- Brad — `1`
- Lucas — `2`
- Ray — `3`

To change them, edit `collaborators.js`. Do not put real account passwords here.

**Security notice:** these PINs are shipped to the browser and can be read from the website source or developer tools. The PIN prompt only identifies a teammate and discourages casual access; it is not authentication or authorization. The current public Supabase RPC endpoints also do not enforce these PINs. Anyone who can reach the Supabase project and its public client configuration may be able to call the RPCs directly. Do not store sensitive graphs or rely on this as a secure access-control system.

### Room manager database update

Run the complete `supabase.sql` script in Supabase SQL Editor. It adds room listing/deletion and stores the last editor name and timestamp per expression. Existing rooms are preserved. If you have an older version of the database, the script drops the previous four-argument expression-operation RPC and replaces it with the five-argument version used by this client.

The homepage remembers the most recently opened room in that browser. The room manager lists rooms from Supabase, so the list is shared across devices. Expression attribution stores only the latest editor per expression, not a full edit history.
