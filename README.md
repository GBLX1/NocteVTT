# NocteVTT

An online virtual tabletop (VTT) for running tabletop RPGs in the browser — a Roll20-style shared map, tokens, dice, and character sheets.

## Pages (static prototypes, front-end only)

- `index.html` — sign-in / sign-up screen
- `dashboard.html` — post-login game selection / creation screen
- `room.html` — the game room: gridded battle map with draggable tokens, plus a sidebar with chat/dice roller and a token list

None of these are wired to a real backend yet — there's no auth, persistence, or real-time sync between players. That's the next phase of the project.

## Deploying with GitHub Pages

1. In the repo on GitHub, go to **Settings → Pages**.
2. Under **Build and deployment**, set **Source** to "Deploy from a branch".
3. Choose the `main` branch and the `/root` folder.
4. Save. The site will be live at `https://<your-username>.github.io/<repo-name>/` within a minute or two.

`.nojekyll` tells GitHub Pages to skip Jekyll processing, since this is plain static HTML.

## Planned next steps

- Real authentication (e.g. Supabase, Clerk, or Auth.js)
- A backend (Node/Express + WebSockets) for real-time sync between players
- Google Drive integration for using your own images as tokens/maps
- Fog of war and GM-only tools on the map
