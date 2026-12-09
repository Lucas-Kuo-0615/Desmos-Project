# Collaborative Desmos

A small real-time collaborative graph workspace. Desmos is used only to render the saved graph; collaborators manage all content through the custom Expression Manager.

## Current architecture

- **Read-only Graph Preview:** Desmos displays the room graph. The expression list, keypad, settings menu, tracing, image feature, and expression interactions are disabled. Pan and zoom remain available locally in each browser.
- **Expression Manager:** a file-explorer style interface with a folder tree on the left and selected-folder contents on the right.
- **Supported item types:** Expression, Note, Table, Folder, and Slider.
- **Dedicated item editor:** opens as a separate screen. Editing fields and style controls are on the left; the right panel previews the complete saved graph plus the unsaved draft.
- **Draft behavior:** Expression, Note, Table, and Folder changes are committed only when Save is pressed. Cancel discards the draft.
- **Slider behavior:** a slider acquires its own item lock while being adjusted; each value change is saved and broadcast automatically, without a Save button.
- **Concurrency:** edits acquire a per-item database lock with a renewable 90-second lease. This prevents collaborators from editing the same item simultaneously while allowing edits to different items.
- **Persistence:** manager items are stored in normalized PostgreSQL rows. Existing room graph settings remain in the legacy room record.
- **Realtime:** Supabase Realtime Broadcast announces item and lock changes; each client reloads the canonical manager rows.
- **Images:** image creation/upload is not supported by the new manager. Legacy image expressions are intentionally not migrated into the manager.

## Important: database migration before deploying the new app

The custom manager requires new Supabase tables and RPC functions. **Run the migration before deploying this application build**, otherwise room loading and editing will fail.

1. Open the Supabase project used by `config.js`.
2. Open **SQL Editor** and create a new query.
3. Copy and run the complete file:
   `supabase/migrations/20261209_custom_expression_manager.sql`
4. Confirm it completes successfully. It adds the manager tables, item-lock table, and RPC functions; adds a manager revision column; and copies supported legacy Desmos expressions into manager rows.
5. Existing rooms and graph settings are retained. The migration is repeatable for already-migrated items. Legacy image expressions are omitted from the manager data.
6. Only after the migration succeeds should the app changes be merged into `main` and deployed.

The migration assumes the existing `public.collab_desmos_rooms` table is present. It does not replace the existing room creation, room listing, rename, deletion, or invitation functions.

## API keys

The browser requires a Desmos API key and Supabase publishable key in `config.js`:

```js
export const config = {
  DESMOS_API_KEY: "your_desmos_api_key",
  SUPABASE_URL: "https://your-project-id.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_your_key"
};
```

These are browser-visible public credentials. Never place a Supabase secret or service-role key in frontend files.

## Local development and build

Requires Node.js 20 or newer.

```bash
npm ci
npm run dev
```

Build the static site:

```bash
npm run build
```

GitHub Pages deploys from `main` using the existing deploy workflow. The feature branch has a separate build-only workflow; it does not deploy to the live site.

## Suggested test checklist

- Open the same room in three separate browsers.
- Confirm the top graph has no expression list, keypad, settings, or image controls, and still supports local pan/zoom.
- Create a Folder and add nested Expressions, Notes, Tables, and Sliders.
- Open an Expression editor and verify the full graph plus the unsaved draft appears in Preview.
- Edit Color, Line Thickness, Line Transparency, and Solid/Dashed/Dotted style; confirm the graph only changes after Save.
- Cancel an edit and confirm the graph and database remain unchanged.
- Open the same item from a second browser while it is locked; confirm that browser cannot edit it.
- Edit different items from different browsers; confirm both changes persist.
- Move a Slider and confirm its value is synchronized without pressing Save.
- Refresh all browsers and confirm the manager and graph reload.
- Check that legacy folders, tables, notes, labels, and styles still render after migration.

## Security note

Team PINs are sent to the browser and are a convenience gate, not secure authentication. Room UUIDs function as invitation tokens. The existing public RPC access model is not a substitute for Supabase Auth and server-enforced room membership. Do not store confidential content in rooms without adding proper authentication and authorization.
